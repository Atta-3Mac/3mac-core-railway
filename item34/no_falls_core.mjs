// Atta: item 34 radical guard (isolated prototype, 2026-12-30).
// One hosting fall must never make the user see a weaker state:
//  - durable last-known-good state + latest, monotonic only;
//  - cold/woken copy adopts group state before first sensitive reply;
//  - wrong replication secret is always 401 (missing secret: 503);
//  - saved state is labelled saved, never live;
//  - retry + peer-group fallback before any weaker answer;
//  - writes fail safe (503, switch hosting) instead of writing on a
//    cold, weaker, or conflicting copy.
// Production requirement: opts.lastGoodStore MUST be durable on the
// hosting (file/DO/KV/DB). The in-memory default is for tests only.
import { makeUnified, HOSTINGS, RELEASE_APPS } from '../unified_core.mjs';
import { GithubReleases } from '../github_releases.mjs';

const json = (body, status = 200, headers = {}) =>
  Response.json(body, { status, headers });
const clone = (x) => JSON.parse(JSON.stringify(x));
const sleep = (ms) => ms > 0
  ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve();

export function hashDashboardState(st) {
  const text = JSON.stringify({ active: st.active, builds: st.builds,
    edits: st.edits, alerts: st.alerts });
  let h = 0xcbf29ce484222325n;
  for (let i = 0; i < text.length; i++) {
    h ^= BigInt(text.charCodeAt(i));
    h = (h * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return h.toString(16).padStart(16, '0');
}

function validState(st) {
  return !!st && HOSTINGS.some((h) => h.id === st.active)
    && ['builds', 'edits', 'alerts'].every((k) => Array.isArray(st[k])
      && st[k].every((x) => x && typeof x === 'object'));
}
function validLatest(rel) {
  return !!rel && Number(rel.version_code) > 0 && !!rel.path;
}
function secretEquals(given, expected) {
  if (!expected || given.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++)
    diff |= given.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

export function makeNoFallsUnified(opts = {}) {
  const selfId = opts.selfId ?? null;
  const replSecret = opts.replSecret ?? null;
  const nowFn = opts.nowFn ?? (() => Date.now());
  const retryAttempts = Math.max(1, opts.retryAttempts ?? 2);
  const retryDelayMs = opts.retryDelayMs ?? 250;
  const peers = (opts.peers ?? HOSTINGS.filter((h) => h.id !== selfId))
    .filter((h) => h && h.base && !/PLACEHOLDER/i.test(h.base));
  const releases = opts.releases ?? new GithubReleases(
    { fetchFn: opts.fetchFn, env: opts.env ?? {} });
  const unified = makeUnified({ ...opts, releases });
  const dashboard = unified.dashboard;

  // Durable last-known-good. Shape:
  // {seq, hash, state, latest:{app:rel}, verifiedAt, source}
  const mem = new Map();
  const lastGoodStore = opts.lastGoodStore ?? {
    get: (k) => mem.get(k), set: (k, v) => mem.set(k, v),
  };
  const KEY = 'item34:lastGood:v1';
  const stats = { containedFalls: 0, weakerRejected: 0, peerFallbacks: 0,
    savedServed: 0, authRejected: 0, writesBlocked: 0, adoptions: 0,
    retries: 0, storeReadFailures: 0, storeWriteFailures: 0,
    duplicateWritesBlocked: 0 };
  // In-process strongest baseline: a store read/write failure must never
  // crash a request or let the floor regress while this copy is alive.
  // Persistence is retried on the next capture.
  let baselineCache = null;
  let baselineReadFailed = false;
  const validBaseline = (v) => !!v && Number.isInteger(v.seq) && v.seq > 0
    && validState(v.state) && hashDashboardState(v.state) === v.hash;
  const strongerBaseline = (a, b) => {
    if (!validBaseline(a)) return validBaseline(b) ? b : null;
    if (!validBaseline(b)) return a;
    if (a.seq !== b.seq) return a.seq > b.seq ? a : b;
    if (a.hash !== b.hash) return a; // never switch same-seq truth
    const latest = { ...(b.latest ?? {}) };
    for (const [app, rel] of Object.entries(a.latest ?? {})) {
      if (validLatest(rel) && (!latest[app]
          || Number(rel.version_code) >= Number(latest[app].version_code)))
        latest[app] = clone(rel);
    }
    return { ...a, latest };
  };
  const readLastGood = () => {
    let stored = null;
    try {
      const v = lastGoodStore.get(KEY);
      if (validBaseline(v)) stored = clone(v);
      baselineReadFailed = false;
    } catch {
      stats.storeReadFailures++;
      baselineReadFailed = true;
    }
    const best = strongerBaseline(baselineCache, stored);
    baselineCache = best ? clone(best) : null;
    return best ? clone(best) : null;
  };
  const writeLastGood = (v) => {
    baselineCache = clone(strongerBaseline(v, baselineCache) ?? v);
    try {
      const accepted = lastGoodStore.set(KEY, clone(baselineCache));
      if (accepted === false) stats.weakerRejected++;
      return accepted !== false;
    } catch {
      stats.storeWriteFailures++;
      stats.containedFalls++;
      return false; // contained: serve safely, retry on next capture
    }
  };
  let warmed = false;
  let warmSource = null; // 'live' | 'adopted' | 'saved'
  let warmPromise = null;
  const inFlightWrites = new Map();

  const localVersion = () => dashboard.version();
  const isWeakerThanSaved = () => {
    const lg = readLastGood();
    if (!lg) return false;
    const v = localVersion();
    return v.seq < lg.seq || (v.seq === lg.seq && v.hash !== lg.hash);
  };

  function captureLocal(source, latestPatch = null) {
    const v = localVersion();
    const st = dashboard.stateOf();
    if (v.seq <= 0 || !validState(st) || hashDashboardState(st) !== v.hash)
      return null;
    const lg = readLastGood();
    if (lg && (v.seq < lg.seq
        || (v.seq === lg.seq && v.hash !== lg.hash))) {
      stats.weakerRejected++;
      return lg; // never regress the durable baseline
    }
    const latest = { ...(lg?.latest ?? {}) };
    for (const [app, rel] of Object.entries(latestPatch ?? {})) {
      if (validLatest(rel)
          && (!latest[app]
            || Number(rel.version_code) >= Number(latest[app].version_code)))
        latest[app] = clone(rel);
    }
    const next = { seq: v.seq, hash: v.hash, state: st, latest,
      verifiedAt: new Date(nowFn()).toISOString(), source };
    writeLastGood(next);
    return next;
  }

  async function fetchJson(fetchFn, url, init = {}) {
    let lastErr = null;
    for (let attempt = 0; attempt < retryAttempts; attempt++) {
      if (attempt > 0) { stats.retries++; await sleep(retryDelayMs); }
      try {
        const r = await fetchFn(url, { ...init,
          signal: init.signal ?? AbortSignal.timeout(5000) });
        if (!r.ok) throw new Error(`peer ${r.status}`);
        return await r.json();
      } catch (e) { lastErr = e; }
    }
    throw lastErr ?? new Error('peer unreachable');
  }

  async function fetchPeerStates(fetchFn) {
    if (!replSecret) return [];
    const out = [];
    await Promise.all(peers.map(async (h) => {
      try {
        const j = await fetchJson(fetchFn, h.base + '/v1/sync/state', {
          headers: { 'x-3mac-repl': replSecret, 'x-3mac-internal': '1' },
        });
        if (j && Number.isInteger(j.seq) && j.seq > 0
            && validState(j.state)
            && hashDashboardState(j.state) === j.hash)
          out.push({ id: h.id, seq: j.seq, hash: j.hash, state: j.state });
      } catch { /* peer down/silent: contained, never served weaker */ }
    }));
    return out;
  }

  function chooseGroupState(peerStates) {
    if (!peerStates.length) return null;
    const maxSeq = Math.max(...peerStates.map((x) => x.seq));
    const top = peerStates.filter((x) => x.seq === maxSeq);
    const counts = {};
    for (const x of top) counts[x.hash] = (counts[x.hash] ?? 0) + 1;
    const ranked = Object.entries(counts).sort((a, b) => b[1] - a[1]);
    // Same-seq conflict needs a strict majority of the top-seq replies;
    // a tie is never guessed.
    if (ranked.length > 1 && ranked[0][1] <= top.length / 2)
      return { conflict: true, seq: maxSeq };
    return top.find((x) => x.hash === ranked[0][0]);
  }

  async function adoptGroupState(fetchFn) {
    const peerStates = await fetchPeerStates(fetchFn);
    const chosen = chooseGroupState(peerStates);
    const v = localVersion();
    if (!chosen) return { ok: false, reason: 'no-peer-state' };
    if (chosen.conflict) {
      stats.containedFalls++;
      return { ok: false, reason: 'same-seq-conflict', seq: chosen.seq };
    }
    if (chosen.seq < v.seq
        || (chosen.seq === v.seq && chosen.hash === v.hash)) {
      captureLocal('live');
      return { ok: true, source: 'live', seq: v.seq };
    }
    // Apply through the dashboard's own authenticated sync door.
    const req = new Request('http://item34.local/v1/sync/push', {
      method: 'POST',
      headers: { 'content-type': 'application/json',
        'x-3mac-repl': replSecret ?? '' },
      body: JSON.stringify({ seq: chosen.seq, hash: chosen.hash,
        state: chosen.state, force: true }),
    });
    const res = await dashboard.handle(req, fetchFn);
    const after = localVersion();
    if (!res.ok || after.seq !== chosen.seq || after.hash !== chosen.hash)
      return { ok: false, reason: 'adopt-apply-failed', status: res.status };
    stats.adoptions++;
    if (v.seq < chosen.seq) stats.containedFalls++;
    captureLocal('adopted');
    return { ok: true, source: 'adopted', seq: after.seq, from: chosen.id };
  }

  async function ensureWarm(fetchFn) {
    if (warmed) return { ok: true, source: warmSource };
    warmPromise ??= (async () => {
      const adopted = await adoptGroupState(fetchFn).catch(
        () => ({ ok: false, reason: 'adopt-error' }));
      if (adopted.ok) {
        warmed = true; warmSource = adopted.source;
        return adopted;
      }
      const lg = readLastGood();
      const v = localVersion();
      if (lg && v.seq >= lg.seq && !isWeakerThanSaved()) {
        captureLocal('live');
        warmed = true; warmSource = 'live';
        return { ok: true, source: 'live', seq: v.seq };
      }
      if (lg) { // serve saved, labelled saved; writes stay blocked
        warmSource = 'saved';
        return { ok: false, source: 'saved', reason: adopted.reason };
      }
      if (v.seq > 0) { // no baseline yet: local state becomes baseline
        captureLocal('live');
        warmed = true; warmSource = 'live';
        return { ok: true, source: 'live', seq: v.seq };
      }
      return { ok: false, reason: adopted.reason ?? 'cold-no-baseline' };
    })();
    try { return await warmPromise; }
    finally { warmPromise = null; }
  }

  async function peerLatest(fetchFn, app) {
    let best = null;
    await Promise.all(peers.map(async (h) => {
      try {
        const j = await fetchJson(fetchFn,
          `${h.base}/v1/app/latest?app=${encodeURIComponent(app)}`,
          { headers: { 'x-3mac-internal': '1' } });
        const rel = j?.latest;
        if (validLatest(rel) && (!best
            || Number(rel.version_code) > Number(best.rel.version_code)))
          best = { rel, stateSource: j.stateSource ?? 'adopted',
            stateVerifiedAt: j.stateVerifiedAt ?? null };
      } catch { /* peer down: contained */ }
    }));
    return best;
  }

  async function handleLatest(url, fetchFn) {
    const app = String(url.searchParams.get('app') ?? '').trim().toLowerCase();
    if (!app) return json({ error: { code: 'VALIDATION',
      message: 'لازم تحدد التطبيق' } }, 400);
    if (!RELEASE_APPS.includes(app)) return json({ error: {
      code: 'NOT_FOUND', message: 'التطبيق مش معروف' } }, 404);
    await ensureWarm(fetchFn);
    const lg = readLastGood();
    if (!lg && baselineReadFailed) {
      // The floor is unreadable and no cached copy exists: never serve a
      // possibly-regressing latest as live truth.
      return json({ ok: false, error: 'latest unverified',
        stateSource: 'unverified',
        messageAr: 'لسه بنتحقق من أحدث نسخة، جرّب استضافة تانية' }, 503,
        { 'x-3mac-state-source': 'unverified' });
    }
    const saved = lg?.latest?.[app] ?? null;

    let candidate = null;
    for (let attempt = 0; attempt < retryAttempts && !candidate; attempt++) {
      if (attempt > 0) { stats.retries++; await sleep(retryDelayMs); }
      try { candidate = await releases.latest(app); } catch { candidate = null; }
      if (!validLatest(candidate)) candidate = null;
    }
    let source = 'live';
    let peerVerifiedAt = null;
    if (!candidate || (saved
        && Number(candidate.version_code) < Number(saved.version_code))) {
      if (candidate) stats.weakerRejected++;
      stats.containedFalls++;
      const peer = await peerLatest(fetchFn, app);
      if (validLatest(peer?.rel) && (!saved
          || Number(peer.rel.version_code) >= Number(saved.version_code))) {
        candidate = peer.rel;
        // A peer's saved latest stays saved; never upgrade its label.
        source = peer.stateSource === 'saved' ? 'saved' : 'adopted';
        peerVerifiedAt = peer.stateVerifiedAt;
        stats.peerFallbacks++;
        if (source === 'saved') stats.savedServed++;
      } else if (saved) {
        candidate = saved; source = 'saved'; stats.savedServed++;
      }
    }
    if (!validLatest(candidate)) {
      // Never invent NO_RELEASE on a cold copy: fail safe so the app
      // switches to another hosting instead of believing "no update".
      return json({ ok: false, error: 'latest unverified',
        stateSource: 'unverified',
        messageAr: 'لسه بنتحقق من أحدث نسخة، جرّب استضافة تانية' }, 503,
        { 'x-3mac-state-source': 'unverified' });
    }
    const fixed = { ...candidate,
      min_version_code: Math.max(candidate.min_version_code || 0,
        candidate.version_code) };
    if (source !== 'saved') captureLocal(source, { [app]: fixed });
    const verifiedAt = source === 'saved'
      ? (peerVerifiedAt ?? lg?.verifiedAt ?? new Date(nowFn()).toISOString())
      : new Date(nowFn()).toISOString();
    return json({ latest: fixed, stateSource: source,
      stateVerifiedAt: verifiedAt }, 200, {
      'cache-control': 'public, max-age=60',
      'x-3mac-state-source': source,
    });
  }

  function savedBody(path) {
    const lg = readLastGood();
    if (!lg) return null;
    stats.savedServed++;
    const base = { ok: true, service: '3mac', active: lg.state.active,
      hostingsTotal: HOSTINGS.length, hostingsPlaceholder: 0,
      appsTotal: RELEASE_APPS.length, seq: lg.seq, hash: lg.hash,
      self: selfId, stateSource: 'saved', stateVerifiedAt: lg.verifiedAt,
      checkedAt: lg.verifiedAt,
      messageAr: 'دي آخر حالة سليمة محفوظة، مش فحص حي' };
    if (path === '/v1/status') {
      base.probeFree = true; base.syncMode = 'change-only';
      base.summary = { allGood: false, active: lg.state.active,
        hostingsTotal: HOSTINGS.length, hostingsPlaceholder: 0,
        messageAr: base.messageAr };
      base.builds = lg.state.builds.slice(-20);
      base.edits = lg.state.edits.slice(-50);
      base.alerts = lg.state.alerts.filter((a) => !a.seen);
    }
    return base;
  }

  async function labelLiveResponse(res, source) {
    if (!res.ok) return res;
    const body = await res.clone().json().catch(() => null);
    if (!body || typeof body !== 'object') return res;
    body.stateSource = source;
    body.stateVerifiedAt = new Date(nowFn()).toISOString();
    if ('hostingsTotal' in body) body.hostingsPlaceholder = 0;
    const headers = new Headers(res.headers);
    headers.set('x-3mac-state-source', source);
    headers.delete('content-length');
    return new Response(JSON.stringify(body),
      { status: res.status, headers });
  }

  const SECRET_PATHS = new Set(['/v1/sync/state', '/v1/sync/push',
    '/v1/transfer-sync', '/v1/repl/events', '/v1/repl/apply']);
  const READ_PATHS = new Set(['/', '/health', '/v1/status',
    '/v1/hostings', '/v1/active']);

  async function handle(request, fetchFn = fetch) {
    const url = new URL(request.url);
    const p = url.pathname.replace(/\/+$/, '') || '/';
    const method = request.method;

    // Protection boundary first: a fall must never open the secret door.
    if (SECRET_PATHS.has(p)) {
      if (!replSecret) {
        stats.authRejected++;
        return json({ ok: false, error: 'internal_secret_not_configured',
          messageAr: 'مزامنة النسخ مقفولة: مفيش سر نسخ مضبوط' }, 503);
      }
      if (!secretEquals(request.headers.get('x-3mac-repl') ?? '',
          replSecret)) {
        stats.authRejected++;
        return json({ ok: false, error: 'unauthorized',
          messageAr: 'مش مصرح: سر مزامنة النسخ ناقص أو غلط' }, 401);
      }
    }

    if (method === 'GET' && p === '/v1/app/latest')
      return handleLatest(url, fetchFn);

    const warm = await ensureWarm(fetchFn);
    const weaker = isWeakerThanSaved();
    const cold = localVersion().seq <= 0 && !readLastGood();

    if (p === '/v1/sync/state' && method === 'GET') {
      if (weaker) { // authenticated peer gets saved truth, labelled
        const lg = readLastGood();
        stats.savedServed++;
        return json({ ok: true, seq: lg.seq, hash: lg.hash, self: selfId,
          state: lg.state, stateSource: 'saved',
          stateVerifiedAt: lg.verifiedAt,
          messageAr: 'دي آخر حالة سليمة محفوظة، مش فحص حي' }, 200,
          { 'x-3mac-state-source': 'saved' });
      }
      if (cold) return json({ ok: false, error: 'warming',
        messageAr: 'النسخة لسه بتصحى وبتتبنى حالة المجموعة' }, 503);
      captureLocal(warm.source ?? 'live');
      return labelLiveResponse(await unified.handle(request, fetchFn),
        warm.source ?? 'live');
    }

    if (READ_PATHS.has(p) && (method === 'GET' || method === 'HEAD')) {
      if (weaker) {
        const body = savedBody(p);
        if (body) return json(body, 200,
          { 'x-3mac-state-source': 'saved' });
      }
      if (cold) return json({ ok: false, error: 'warming',
        stateSource: 'unverified',
        messageAr: 'النسخة لسه بتصحى وبتتبنى حالة المجموعة' }, 503,
        { 'x-3mac-state-source': 'unverified' });
      captureLocal(warm.source ?? 'live');
      return labelLiveResponse(await unified.handle(request, fetchFn),
        warm.source ?? 'live');
    }

    // Nothing except the labelled read paths above, latest, the secret
    // state door, and manual repair may run on a cold/weaker/saved copy:
    // app GET reads and OPTIONS are contained too, not only writes.
    const repairPath = p === '/v1/self-heal/tick'
      || p === '/v1/failover-check';
    if (!repairPath && (cold || weaker || warm.source === 'saved')) {
      stats.writesBlocked++; stats.containedFalls++;
      return json({ ok: false, error: 'copy not adopted yet',
        stateSource: warm.source ?? 'unverified',
        messageAr: 'النسخة دي لسه ما تبنتش حالة المجموعة، بدّل لاستضافة تانية' },
        503, { 'x-3mac-state-source': warm.source ?? 'unverified' });
    }

    const execute = async () => {
      const res = await unified.handle(request, fetchFn);
      if (res.ok && localVersion().seq > 0 && !isWeakerThanSaved())
        captureLocal(warm.source ?? 'live');
      return res;
    };

    // Concurrent duplicate writes with one idempotency key execute once;
    // duplicates await the same result. Completed writes are not cached:
    // a later retry is the app layer's idempotency contract.
    const idemKey = request.headers.get('idempotency-key');
    const isWrite = method !== 'GET' && method !== 'HEAD'
      && method !== 'OPTIONS';
    if (!isWrite || !idemKey) return execute();
    const bodyText = await request.clone().text().catch(() => '');
    const fingerprint = `${method} ${p} ${bodyText}`;
    const flightKey = `${method} ${p} ${idemKey}`;
    const existing = inFlightWrites.get(flightKey);
    if (existing) {
      if (existing.fingerprint !== fingerprint)
        return json({ ok: false, error: 'idempotency key conflict',
          messageAr: 'مفتاح عدم التكرار مستخدم في طلب مختلف' }, 409);
      stats.duplicateWritesBlocked++;
      const shared = await existing.promise;
      return shared.clone();
    }
    const promise = execute();
    inFlightWrites.set(flightKey, { fingerprint, promise });
    try {
      const res = await promise;
      return res.clone();
    } finally {
      if (inFlightWrites.get(flightKey)?.promise === promise)
        inFlightWrites.delete(flightKey);
    }
  }

  return { handle, unified, dashboard, ensureWarm,
    lastGood: readLastGood, stats: () => ({ ...stats }) };
}
