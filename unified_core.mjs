// Atta: 3Mac unified core — ONE logic for all 10 hostings (Mahmoud
// 2026-12-28: every hosting carries app server + forced update +
// dashboard; on failover the mission keeps working).
//
// Routing in one copy:
//  - dashboard paths            -> dashboard_core (synced seq/hash state)
//  - GET /v1/app/latest         -> GitHub Releases, stateless: every copy
//                                  answers alone, path = absolute GitHub
//                                  URL, min_version_code never below code
//  - GET /dl/apk/<app>-<n>.apk  -> 302 to the same file on GitHub
//  - app API (everything else)  -> local app handler when this copy is the
//                                  active writer (or a caught-up replica
//                                  for GET reads); otherwise proxied to
//                                  the active copy, so apps can hit ANY
//                                  of the 10 bases and still work
//  - /v1/repl/*                 -> DB replication: the active writer
//                                  broadcasts every mutating SQL statement
//                                  (captured at the __dbv3 bridge) with a
//                                  monotonic seq; replicas replay in
//                                  order, idempotently, gap = refuse.
//                                  Fail-closed: no shared repl secret
//                                  configured -> apply answers 503.
// Single-writer rule: only the dashboard-state `active` copy accepts app
// writes locally; everyone else forwards. Failover = dashboard tick moves
// `active`; the new writer continues repl seq from its applied max.
// Web APIs only here; per-hosting entry injects store/appHandler/fetch.
import { makeDashboard, makeStore, HOSTINGS } from './dashboard_core.js';
import { GithubReleases, RELEASE_APPS } from './github_releases.mjs';
import { SmallUpdates } from './small_update.mjs';

export { HOSTINGS, RELEASE_APPS };
const DASHBOARD_PATHS = new Set(['/', '/health', '/v1/status', '/v1/hostings',
  '/v1/active', '/v1/builds', '/v1/edit-requests', '/v1/edit-requests/status',
  '/v1/transfer', '/v1/transfer-sync', '/v1/failover-check', '/v1/alerts',
  '/v1/alerts/seen', '/v1/log', '/v1/sync/state', '/v1/sync/push',
  '/v1/self-heal', '/v1/self-heal/tick', '/v1/rollback']);
const json = (body, status = 200) => Response.json(body, { status });

export function makeUnified(opts = {}) {
  const selfId = HOSTINGS.some(h => h.id === opts.selfId) ? opts.selfId : null;
  const dashboard = makeDashboard(opts.dashboardStore ?? makeStore(),
    { selfId, token: opts.dashboardToken ?? null,
      internalSecret: opts.replSecret ?? null,
      retryDelayMs: opts.retryDelayMs ?? 2500,
      probeTimeoutMs: opts.probeTimeoutMs ?? 8000,
      tickIntervalMs: opts.tickIntervalMs ?? 10000 });
  const releases = opts.releases ?? new GithubReleases(
    { fetchFn: opts.fetchFn, env: opts.env ?? {} });
  const smallUpdates = opts.smallUpdates ?? new SmallUpdates(
    { fetchFn: opts.fetchFn, env: opts.env ?? {} });
  const appHandler = opts.appHandler ?? null; // (Request)=>Promise<Response>
  const repl = opts.repl ?? null; // {appliedSeq(), apply(events), pending(), clearPending()}
  const replSecret = opts.replSecret ?? null;
  const replicaReads = opts.replicaReads ?? true;

  const activeId = () => dashboard.stateOf().active;
  const activeBase = () => HOSTINGS.find(h => h.id === activeId())?.base;
  const isActive = () => selfId !== null && selfId === activeId();

  async function appLatest(url, request) {
    const app = String(url.searchParams.get('app') ?? '').trim().toLowerCase();
    const err = (status, code, message) => json({ error: { code, message } }, status);
    if (!app) return err(400, 'VALIDATION', 'لازم تحدد التطبيق');
    if (!RELEASE_APPS.includes(app)) return err(404, 'NOT_FOUND', 'التطبيق مش معروف');
    const rel = await releases.latest(app);
    if (!rel) return err(404, 'NO_RELEASE', 'مفيش نسخة منشورة للتطبيق ده');
    // Forced update: announced minimum never below the announced code,
    // download path always the absolute GitHub URL (never a local /dl/).
    const fixed = { ...rel, path: rel.path,
      min_version_code: Math.max(rel.min_version_code || 0, rel.version_code) };
    const body = JSON.stringify({ latest: fixed });
    return new Response(body, { status: 200, headers: {
      'content-type': 'application/json', 'cache-control': 'public, max-age=60' } });
  }

  // After a local write on the active copy: broadcast captured SQL events
  // to the other 9 in parallel; acks/lagging named like dashboard sync.
  async function broadcastRepl(fetchFn) {
    if (!repl) return null;
    const events = repl.pending();
    if (!events.length) return { events: 0, acks: 0, lagging: [] };
    const payload = { from: selfId, epoch: dashboard.version().seq, events };
    const results = {};
    await Promise.all(HOSTINGS.filter(h => h.id !== selfId).map(async h => {
      try {
        const r = await fetchFn(h.base + '/v1/repl/apply', { method: 'POST',
          headers: { 'content-type': 'application/json', 'x-3mac-internal': '1',
            ...(replSecret ? { 'x-3mac-repl': replSecret } : {}) },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(5000) });
        results[h.id] = r.status;
      } catch (e) { results[h.id] = String(e?.message ?? e).slice(0, 60); }
    }));
    repl.clearPending();
    const lagging = Object.keys(results).filter(id => results[id] !== 200);
    return { events: events.length,
      acks: Object.values(results).filter(v => v === 200).length, lagging };
  }

  async function handle(request, fetchFn = fetch) {
    const url = new URL(request.url);
    const p = url.pathname.replace(/\/+$/, '') || '/';
    const method = request.method;

    if (DASHBOARD_PATHS.has(p)) return dashboard.handle(request, fetchFn);
    if (method === 'GET' && p === '/v1/app/latest') return appLatest(url, request);
    const su = p.match(/^\/v1\/small-update\/(customer|partner|driver|admin)\/(manifest\.json|patch_\d+\.evc)$/);
    if (method === 'GET' && su) {
      const res = await smallUpdates.handle(su[1], su[2]);
      return res ?? json({ ok: false, error: 'no small update',
        messageAr: 'مفيش تحديث صغير للتطبيق ده' }, 404);
    }
    const dl = p.match(/^\/dl\/apk\/(customer|partner|driver|admin)-(\d+)\.apk$/);
    if (method === 'GET' && dl) {
      const repo = releases.repo ?? 'atta23538210/3mac-build-runner';
      return Response.redirect(
        `https://github.com/${repo}/releases/download/apk-${dl[1]}-${dl[2]}/${dl[1]}-${dl[2]}.apk`, 302);
    }

    if (p === '/v1/repl/state' && method === 'GET') {
      return json({ ok: true, self: selfId, active: activeId(),
        appliedSeq: repl ? repl.appliedSeq() : null,
        epoch: dashboard.version().seq,
        messageAr: 'حالة نسخ قاعدة البيانات' });
    }
    // Catch-up pull: a new/lagging/ephemeral copy (Vercel /tmp, Supabase
    // cold start) fetches the events it missed from any copy holding
    // them. Same fail-closed secret gate as apply.
    if (p === '/v1/repl/events' && method === 'GET') {
      if (!replSecret) return json({ ok: false, error: 'repl secret not configured',
        messageAr: 'النسخ مقفول: مفيش سر نسخ مضبوط' }, 503);
      if (request.headers.get('x-3mac-repl') !== replSecret)
        return json({ ok: false, error: 'unauthorized', messageAr: 'مش مصرح' }, 401);
      if (!repl?.eventsSince) return json({ ok: false, error: 'no replica store',
        messageAr: 'النسخة دي مفيهاش قاعدة بيانات' }, 501);
      const since = Math.max(0, Math.trunc(Number(url.searchParams.get('since')) || 0));
      const limit = Math.min(1000, Math.max(1,
        Math.trunc(Number(url.searchParams.get('limit')) || 1000)));
      const events = repl.eventsSince(since).slice(0, limit);
      return json({ ok: true, self: selfId, since, events,
        appliedSeq: repl.appliedSeq(), messageAr: 'أحداث النسخ المطلوبة' });
    }
    if (p === '/v1/repl/apply' && method === 'POST') {
      if (!replSecret) return json({ ok: false, error: 'repl secret not configured',
        messageAr: 'النسخ مقفول: مفيش سر نسخ مضبوط' }, 503);
      if (request.headers.get('x-3mac-repl') !== replSecret)
        return json({ ok: false, error: 'unauthorized', messageAr: 'مش مصرح' }, 401);
      if (!repl) return json({ ok: false, error: 'no replica store',
        messageAr: 'النسخة دي مفيهاش قاعدة بيانات' }, 501);
      const b = await request.json().catch(() => null);
      if (!b || !Array.isArray(b.events))
        return json({ ok: false, error: 'events required', messageAr: 'مفيش أحداث' }, 400);
      // Only the current active writer may feed replicas (split-brain guard).
      if (b.from !== activeId())
        return json({ ok: false, error: 'not active writer', active: activeId(),
          messageAr: 'الكاتب ده مش الشغال دلوقتي' }, 409);
      try {
        const out = repl.apply(b.events);
        return json({ ok: true, ...out, messageAr: 'اتنسخ وبقينا زي بعض' });
      } catch (e) {
        return json({ ok: false, error: String(e?.message ?? e).slice(0, 120),
          appliedSeq: repl.appliedSeq(), messageAr: 'النسخ وقف: فجوة أو خطأ' }, 409);
      }
    }

    // App API: local when active writer, replica GET reads when caught up,
    // otherwise proxy to the active copy (apps may call any of the 10).
    const proxied = request.headers.get('x-3mac-proxied') === '1';
    const serveLocal = appHandler && (isActive() || proxied
      || (replicaReads && method === 'GET'));
    if (serveLocal) {
      const res = await appHandler(request);
      if (isActive() && method !== 'GET' && method !== 'HEAD'
          && res.status >= 200 && res.status < 300) {
        const sent = await broadcastRepl(fetchFn).catch(() => null);
        if (sent?.events) {
          const headers = new Headers(res.headers);
          headers.set('x-3mac-repl-events', String(sent.events));
          headers.set('x-3mac-repl-acks', String(sent.acks));
          return new Response(res.body, { status: res.status, headers });
        }
      }
      return res;
    }
    if (!proxied && activeBase() && !isActive()) {
      const headers = new Headers(request.headers);
      headers.set('x-3mac-proxied', '1');
      const body = method === 'GET' || method === 'HEAD'
        ? undefined : await request.arrayBuffer();
      try {
        return await fetchFn(activeBase() + url.pathname + url.search,
          { method, headers, body, signal: AbortSignal.timeout(15000) });
      } catch {
        return json({ ok: false, error: 'active unreachable', active: activeId(),
          messageAr: 'الاستضافة الشغالة مش بترد، جاري التبديل' }, 502);
      }
    }
    return json({ ok: false, error: 'no app handler on this copy', self: selfId,
      active: activeId(), messageAr: 'النسخة دي لسه مش جاهزة لشغل التطبيقات' }, 501);
  }

  // Pull every event this copy missed, in batches, from the active
  // writer; if the writer is down (or this copy IS the writer but
  // cold-started empty on ephemeral disk), pull from the peer holding
  // the highest appliedSeq instead. Never invents state: a failed
  // pull returns ok:false and the copy keeps proxying writes.
  async function catchUp(fetchFn = fetch) {
    if (!repl?.eventsSince) return { ok: false, error: 'no replica store',
      appliedSeq: repl ? repl.appliedSeq() : null };
    if (!replSecret) return { ok: false,
      error: 'repl secret not configured', appliedSeq: repl.appliedSeq() };
    if (isActive() && repl.appliedSeq() > 0)
      return { ok: true, applied: 0, appliedSeq: repl.appliedSeq(),
        active: activeId(), self: true };
    const pullFrom = async (base) => {
      let applied = 0;
      for (let i = 0; i < 50; i++) {
        const since = repl.appliedSeq();
        const r = await fetchFn(
          `${base}/v1/repl/events?since=${since}&limit=1000`,
          { headers: { 'x-3mac-repl': replSecret, 'x-3mac-internal': '1' },
            signal: AbortSignal.timeout(10000) });
        if (!r.ok) throw new Error(`source answered ${r.status}`);
        const b = await r.json();
        if (!Array.isArray(b.events) || !b.events.length) break;
        applied += repl.apply(b.events).applied;
        if (b.events.length < 1000) break;
      }
      return applied;
    };
    if (!isActive() && activeBase()) {
      try {
        const applied = await pullFrom(activeBase());
        return { ok: true, applied, appliedSeq: repl.appliedSeq(),
          active: activeId(), source: activeId() };
      } catch { /* writer down: fall through to best peer */ }
    }
    let best = null;
    await Promise.all(HOSTINGS.filter(h => h.id !== selfId).map(async h => {
      try {
        const r = await fetchFn(h.base + '/v1/repl/state',
          { headers: { 'x-3mac-internal': '1' },
            signal: AbortSignal.timeout(5000) });
        if (!r.ok) return;
        const b = await r.json();
        if (Number(b.appliedSeq) > repl.appliedSeq()
            && (!best || Number(b.appliedSeq) > best.seq))
          best = { id: h.id, base: h.base, seq: Number(b.appliedSeq) };
      } catch { /* peer down */ }
    }));
    if (!best) return { ok: isActive(), applied: 0,
      appliedSeq: repl.appliedSeq(), active: activeId(),
      ...(isActive() ? { self: true }
        : { error: 'no peer ahead of this copy' }) };
    try {
      const applied = await pullFrom(best.base);
      return { ok: true, applied, appliedSeq: repl.appliedSeq(),
        active: activeId(), source: best.id };
    } catch (e) {
      return { ok: false, error: String(e?.message ?? e).slice(0, 120),
        appliedSeq: repl.appliedSeq(), active: activeId() };
    }
  }

  async function tick(fetchFn) {
    const out = await dashboard.tick(fetchFn);
    // Becoming the writer: the app logic keeps in-memory caches, so it
    // must re-read its DB before accepting writes (proven in simulation:
    // a replica-turned-writer without reboot fails with SERVER_ERROR).
    if (out?.moved?.to === selfId && opts.onBecomeActive)
      await opts.onBecomeActive(out.moved);
    return out;
  }
  return { handle, dashboard, activeId, isActive, tick, catchUp,
    startSelfHeal: (f) => dashboard.startSelfHeal(f),
    stopSelfHeal: () => dashboard.stopSelfHeal() };
}
