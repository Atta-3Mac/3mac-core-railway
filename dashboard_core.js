// Atta: 3Mac dashboard core — one logic, Web APIs only (fetch/Request/Response).
// Runs unchanged on every hosting: no Cloudflare-only storage (no D1/KV).
// State is injected: pass a store {get,set}; default is in-memory (per-instance).
// Easy-use contract: every reply carries `messageAr` (one simple Arabic line),
// /v1/status carries a ready-made `summary`, hostings are probed in parallel
// with `latencyMs`, and a transfer to the already-active hosting is a safe no-op.
// Self-healing, change-only (Mahmoud 2026-12-28, strongest quota fix):
// NO periodic checks at all — no timer, no opportunistic tick, no boot
// probe, and /v1/status + /v1/hostings never probe (last-known only), so
// the dashboard consumes ~zero of Cloudflare's free request quota while
// idle. Copies sync only when something changes (full-state broadcast).
// A failed send to the active hosting is itself the down-signal: instant
// failover to the highest-ranked copy that acked that same broadcast.
// Failback needs 2 consecutive acked broadcasts from a higher-ranked copy
// (anti-flap; service already works meanwhile). tick() survives only as an
// explicit manual repair (/v1/self-heal/tick, /v1/failover-check).
// Bonto 502 fix (2026-12-28): a change reply returns IMMEDIATELY after the
// local commit; the broadcast runs in the background (serialized, errors
// caught + logged, ctx.waitUntil honored when the wrapper passes it), so a
// slow/dead peer or a short gateway timeout can never 502 the change
// itself. Placeholder bases are never contacted. Broadcast timeout 2s.
// Corrupt local state -> restored from the newest of 8 good snapshots;
// POST /v1/rollback restores a snapshot as a new version and broadcasts it.

export const HOSTINGS = [
  // Mahmoud 2026-12-28: three Cloudflare accounts first (strongest), then the rest.
  // Real cloudflare2/cloudflare3 URLs verified 2026-12-29.
  // DockHosting real URL verified live 2026-12-28 (ok, self=dockhosting, seq=258).
  { id:'cloudflare',  name:'Cloudflare',  rank:1, kind:'compute', base:'https://mac3-serverless.752atta.workers.dev', health:'https://mac3-serverless.752atta.workers.dev/health' },
  { id:'cloudflare2', name:'Cloudflare 2', rank:2, kind:'compute', base:'https://3mac-core.at752ta.workers.dev', health:'https://3mac-core.at752ta.workers.dev/health' },
  { id:'cloudflare3', name:'Cloudflare 3', rank:3, kind:'compute', base:'https://3mac-core.3mac.workers.dev', health:'https://3mac-core.3mac.workers.dev/health' },
  { id:'vercel',      name:'Vercel',      rank:4, kind:'compute', base:'https://3mac-core.vercel.app', health:'https://3mac-core.vercel.app/health' },
  { id:'bonto',       name:'Bonto',       rank:5, kind:'compute', base:'https://atta752-core.bonto.page', health:'https://atta752-core.bonto.page/health' }, // replaced Netlify 2026-12-28: production deploys paused, operational credits exhausted
  { id:'snapdeploy',  name:'SnapDeploy',  rank:6, kind:'compute', base:'https://3mac-core-f473e.containers.snapdeploy.app', health:'https://3mac-core-f473e.containers.snapdeploy.app/health' }, // free tier sleeps: first probe may 503 while waking
  { id:'dockhosting', name:'DockHosting', rank:7, kind:'compute', base:'https://3mac-core-railway.dockhosting.cloud', health:'https://3mac-core-railway.dockhosting.cloud/health' }, // replaced Cloady 2026-12-28 (Mahmoud: Cloady asked for payment; Render/Botkeep rejected: card / manual renewal)
  { id:'supabase',    name:'Supabase',    rank:8, kind:'compute', base:'https://bgvpkvoznjfozspapufu.supabase.co/functions/v1/core', health:'https://bgvpkvoznjfozspapufu.supabase.co/functions/v1/core/health' },
  { id:'railway',     name:'Railway',     rank:9, kind:'compute', base:'https://3mac-core-railway-production.up.railway.app', health:'https://3mac-core-railway-production.up.railway.app/health' },
  { id:'reverhost',   name:'Reverhost',   rank:10, kind:'compute', base:'https://3mac-core-5d297f8a.reverhost.com', health:'https://3mac-core-5d297f8a.reverhost.com/health' }, // new app 2026-12-28
  // Removed by Mahmoud's order: Firebase + GitHub Pages (static), Wispbyte (IP:port), Bot-Hosting (manual renewal), Netlify (credits exhausted, replaced by Bonto).
  // Back4App deleted 2026-12-27 — never listed. Deno signups closed — replaced by Supabase.
];

// Static snapshot, NOT live data: build/apkBytes are from builds 146-155
// (stale — newer builds exist but their exact APK bytes are not recorded
// here, so they are flagged stale instead of guessed). liveVersion is the
// phone version last confirmed 2026-12-28 (9017/9114/9214/9320); the bump
// to 9018/9115/9215/9321 was not published to the phone at that check.
// Update this block + APPS_LIVE_CONFIRMED_AT on every real publish.
export const APPS_LIVE_CONFIRMED_AT = '2026-12-28';
export const APPS = [
  { id:'customer', name:'العميل',  build:146, apkBytes:59951552, liveVersion:9017 },
  { id:'admin',    name:'الأدمن',  build:153, apkBytes:59879744, liveVersion:9320 },
  { id:'driver',   name:'الطيار',  build:154, apkBytes:57814286, liveVersion:9214 },
  { id:'partner',  name:'المطعم',  build:155, apkBytes:59244843, liveVersion:9114 },
].map(a => ({ ...a, apkSizeMB: Math.round(a.apkBytes / 1048576 * 100) / 100 }));

const BUILD_RESULTS = ['success', 'failed', 'failure', 'cancelled', 'running'];
const EDIT_STATUSES = ['جديد', 'شغالين عليه', 'خلص', 'مرفوض'];
const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET,POST,OPTIONS',
  'access-control-allow-headers': 'content-type,x-3mac-token,x-3mac-internal,x-3mac-repl,if-none-match',
  'access-control-expose-headers': 'etag',
};
const json = (body, status = 200, extraHeaders = {}) =>
  Response.json(body, { status, headers: { ...CORS, ...extraHeaders } });
const cleanText = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

export function makeStore() {
  const m = new Map();
  return { get:(k)=>m.get(k), set:(k,v)=>m.set(k,v) };
}

export function makeDashboard(store = makeStore(), opts = {}) {
  // Mahmoud's standing decision: no dashboard protection token. The
  // optional token therefore stays optional for dashboard/user routes.
  // Peer-to-peer state sync is a different boundary: it always requires
  // the existing shared replication secret (MAC3_REPL_SECRET), passed
  // here as internalSecret by the unified core. Never reuse the public
  // dashboard's optional token as the peer-sync credential.
  const token = opts.token ?? null;
  const internalSecret = opts.internalSecret ?? opts.replSecret ?? null;
  const probeTimeoutMs = opts.probeTimeoutMs ?? 8000;
  const retryDelayMs = opts.retryDelayMs ?? 2500; // SnapDeploy wake-up wait
  const broadcastTimeoutMs = opts.broadcastTimeoutMs ?? 2000; // was 5000: Bonto gateway 502'd waiting on slowest peer
  const selfId = HOSTINGS.some(h => h.id === opts.selfId) ? opts.selfId : null;
  const tickIntervalMs = 0; // periodic checks abolished (change-only sync);
  // opts.tickIntervalMs is ignored on purpose: a tick on ANY copy probes
  // the Cloudflare copies, so no copy may tick on a timer.

  // Migrate old/invalid state (e.g. a removed static hosting) to rank 1.
  if (!HOSTINGS.some(h => h.id === store.get('active'))) store.set('active', 'cloudflare');
  for (const k of ['builds', 'edits', 'alerts', 'log'])
    if (!Array.isArray(store.get(k))) store.set(k, []);
  if (typeof store.get('fails') !== 'number') store.set('fails', 0);

  const log = (event, detail) => {
    const l = store.get('log'); l.push({ at:new Date().toISOString(), event, detail });
    store.set('log', l.slice(-500));
  };
  const alert = (text) => {
    const a = store.get('alerts'); a.push({ at:new Date().toISOString(), text, seen:false });
    store.set('alerts', a.slice(-100)); log('alert', text);
  };
  const activeHosting = () => HOSTINGS.find(h => h.id === store.get('active')) ?? HOSTINGS[0];
  const rememberHealth = (id, up, extra = {}) => {
    const ph = store.get('peerHealth');
    ph[id] = { up, at: new Date().toISOString(), ...extra };
    store.set('peerHealth', ph);
  };
  // Status view with ZERO outbound requests: self is up by definition,
  // peers are whatever the last real send / manual probe proved.
  const isPlaceholder = (h) => /PLACEHOLDER/i.test(h.base);
  const realHostings = () => HOSTINGS.filter(h => !isPlaceholder(h));
  const lastKnownHostings = () => HOSTINGS.map(h => {
    if (isPlaceholder(h))
      return { ...h, up:false, known:false, placeholder:true, latencyMs:null,
        stateAr:'لسه مش جاهزة', lastKnownAt:null };
    if (h.id === selfId)
      return { ...h, up:true, known:true, latencyMs:null, stateAr:'شغالة',
        lastKnownAt: new Date().toISOString() };
    const k = store.get('peerHealth')[h.id];
    if (!k) return { ...h, up:false, known:false, latencyMs:null,
      stateAr:'مش معروفة لسه', lastKnownAt:null };
    return { ...h, up:k.up === true, known:true, status:k.status ?? null,
      reason:k.reason ?? null, latencyMs:k.latencyMs ?? null,
      stateAr: k.up ? 'شغالة' : 'واقفة', lastKnownAt:k.at };
  });

  // ---- synced state: the part that must be 100% identical on all 10 copies.
  // Local-only (never synced, would diverge forever): log, fails, heal stats.
  if (!Number.isInteger(store.get('seq')) || store.get('seq') < 0) store.set('seq', 0);
  if (!Array.isArray(store.get('snapshots'))) store.set('snapshots', []);
  if (!store.get('heal') || typeof store.get('heal') !== 'object')
    store.set('heal', { ticks:0, repairs:0, failovers:0, failbacks:0, rollbacks:0,
      syncPushes:0, syncAcks:0, sendFailovers:0, sendFailbacks:0,
      lastTickAt:null, lastSync:null, lastMove:null, failbackTarget:null, failbackStable:0 });
  for (const k of ['sendFailovers','sendFailbacks']) // heal records persisted before change-only
    if (typeof store.get('heal')[k] !== 'number') store.get('heal')[k] = 0;
  // Last-known peer health (local only, never synced): learned from real
  // sends and explicit manual probes — never from periodic probing.
  if (!store.get('peerHealth') || typeof store.get('peerHealth') !== 'object')
    store.set('peerHealth', {});
  const heal = () => store.get('heal');
  const clone = (x) => JSON.parse(JSON.stringify(x));
  const stateOf = () => clone({ active: store.get('active'), builds: store.get('builds'),
    edits: store.get('edits'), alerts: store.get('alerts') });
  const validState = (st) => !!st && HOSTINGS.some(h => h.id === st.active)
    && ['builds','edits','alerts'].every(k => Array.isArray(st[k])
      && st[k].every(x => x && typeof x === 'object'));
  // FNV-1a 64-bit over canonical JSON: same state -> same hash on every copy.
  const hashState = (st) => {
    const text = JSON.stringify({ active:st.active, builds:st.builds, edits:st.edits, alerts:st.alerts });
    let h = 0xcbf29ce484222325n;
    for (let i = 0; i < text.length; i++) { h ^= BigInt(text.charCodeAt(i)); h = (h * 0x100000001b3n) & 0xffffffffffffffffn; }
    return h.toString(16).padStart(16, '0');
  };
  const snapshot = () => {
    const st = stateOf();
    const snaps = store.get('snapshots').filter(x => x.seq !== store.get('seq'));
    snaps.push({ seq: store.get('seq'), hash: hashState(st), at: new Date().toISOString(), state: st });
    store.set('snapshots', snaps.slice(-8)); // keep last 8 good copies for rollback
  };
  if (!store.get('snapshots').length && validState(stateOf())) snapshot();
  const applyState = (st, seq) => {
    const c = clone(st);
    store.set('active', c.active); store.set('builds', c.builds);
    store.set('edits', c.edits); store.set('alerts', c.alerts);
    store.set('seq', seq); store.set('fails', 0); snapshot();
  };
  // Every real change = new version + snapshot. Broadcast is separate (async).
  const commit = () => { store.set('seq', store.get('seq') + 1); snapshot(); return store.get('seq'); };
  const version = () => ({ seq: store.get('seq'), hash: hashState(stateOf()), self: selfId });
  // Light polling (dashboard app): /v1/status + /v1/hostings carry an ETag
  // over everything they display that can change (synced state via
  // seq+hash, last-known peer health, last sync, static APPS/HOSTINGS).
  // If-None-Match match -> 304 with no body, so an unchanged poll costs
  // ~zero bytes/CPU. (Request COUNT is cut app-side by adaptive polling;
  // a 304 still counts as one request on the hosting quota.)
  const fnv = (text) => {
    let h = 0xcbf29ce484222325n;
    for (let i = 0; i < text.length; i++) { h ^= BigInt(text.charCodeAt(i)); h = (h * 0x100000001b3n) & 0xffffffffffffffffn; }
    return h.toString(16).padStart(16, '0');
  };
  const statusEtag = () => {
    const v = version();
    const extra = fnv(JSON.stringify({ peerHealth: store.get('peerHealth'),
      lastSync: heal().lastSync, apps: APPS, appsAt: APPS_LIVE_CONFIRMED_AT,
      hostings: HOSTINGS.map(h => h.id), self: selfId }));
    return `"${v.seq}-${v.hash}-${extra}"`;
  };
  const notModified = (request, etag) =>
    (request.headers.get('if-none-match') ?? '').split(',').map(s => s.trim()).includes(etag)
      ? new Response(null, { status: 304, headers: { ...CORS, etag } }) : null;
  // checkedAt = newest PEER evidence only. Self is up by definition with
  // lastKnownAt=now, which would make checkedAt always "now" and hide
  // how stale the peer picture really is.
  const checkedAt = (hostings) => hostings
    .filter(h => h.id !== selfId).map(h => h.lastKnownAt).filter(Boolean).sort().at(-1) ?? null;

  async function probe(h, fetchFn) {
    const started = Date.now();
    let last = { ...h, up:false, reason:'not-published' };
    for (let attempt = 0; attempt < 2; attempt++) { // 2nd attempt covers SnapDeploy wake-up 503
      try {
        const r = await fetchFn(h.health, { headers:{'x-3mac-internal':'1'}, signal: AbortSignal.timeout(probeTimeoutMs) });
        if (r.ok) {
          let body = null;
          try { body = await r.clone?.().json(); } catch { body = null; }
          // legacy Cloudflare /v1/edit-requests has no ok field: absent ok + HTTP 200 counts as up
          if (body && 'ok' in body && body.ok !== true) {
            last = { ...h, up:false, status:r.status, reason:'ok!=true' };
            continue;
          }
          const okResult = { ...h, up:true, known:true, status:r.status,
            latencyMs: Date.now() - started, stateAr:'شغالة' };
          rememberHealth(h.id, true, { status:r.status, latencyMs:okResult.latencyMs });
          return okResult;
        }
        last = { ...h, up:false, status:r.status, reason:'HTTP ' + r.status };
        if (r.status === 503 && attempt === 0 && retryDelayMs > 0)
          await new Promise(res => setTimeout(res, retryDelayMs)); // waking container
      } catch (e) { last = { ...h, up:false, reason:String(e?.message ?? e).slice(0, 80) }; }
    }
    const downResult = { ...last, known:true, latencyMs: Date.now() - started, stateAr:'واقفة' };
    rememberHealth(h.id, false, { status:last.status ?? null,
      reason:last.reason ?? null, latencyMs:downResult.latencyMs });
    return downResult;
  }
  // Parallel: status answers in the slowest single probe, not the sum of 8.
  const probeAll = (fetchFn) => Promise.all(realHostings().map(h => probe(h, fetchFn)));

  const secretEquals = (given, expected) => {
    if (!expected || given.length !== expected.length) return false;
    let diff = 0;
    for (let i = 0; i < expected.length; i++)
      diff |= given.charCodeAt(i) ^ expected.charCodeAt(i);
    return diff === 0;
  };
  const authed = (request) => {
    // Dashboard/user routes: no token configured means Mahmoud chose an
    // open dashboard, so these routes remain available. If a token is
    // configured later by his explicit decision, enforce it exactly.
    if (!token) return true;
    return secretEquals(request.headers.get('x-3mac-token') ?? '', token);
  };
  const unauthorized = () => json({ ok:false, error:'unauthorized',
    messageAr:'مش مصرح: التوكن ناقص أو غلط' }, 401);
  const internalAuthed = (request) =>
    secretEquals(request.headers.get('x-3mac-repl') ?? '', internalSecret);
  const internalUnauthorized = () => !internalSecret
    ? json({ ok:false, error:'internal_secret_not_configured',
        messageAr:'مزامنة النسخ مقفولة: مفيش سر نسخ مضبوط على الاستضافة دي' }, 503)
    : json({ ok:false, error:'unauthorized',
        messageAr:'مش مصرح: سر مزامنة النسخ ناقص أو غلط' }, 401);

  // Placeholder bases are never contacted: no broadcast, no probe, no quota.
  const peers = () => HOSTINGS.filter(h => h.id !== selfId && !isPlaceholder(h));
  const authHeaders = () => ({ 'content-type':'application/json', 'x-3mac-internal':'1',
    ...(token ? { 'x-3mac-token': token } : {}),
    ...(internalSecret ? { 'x-3mac-repl': internalSecret } : {}) });

  // Instant sync on change only: push the full versioned state to the
  // other copies in parallel; each ack carries its seq+hash so lagging
  // copies are named. The send results double as the ONLY liveness
  // signal (no periodic probing): a failed send to the active hosting
  // fails over instantly to the highest-ranked copy that acked this
  // same broadcast (or self); a higher-ranked copy acking 2 broadcasts
  // in a row earns failback. Manual transfer / manual tick broadcasts
  // pass evaluate:false so a human's explicit choice is never undone
  // and a switch never chains into another switch within one change.
  async function switchActive(fetchFn, to, kind) {
    const from = store.get('active');
    const target = HOSTINGS.find(h => h.id === to);
    const fromName = HOSTINGS.find(h => h.id === from)?.name ?? from;
    store.set('active', to); store.set('fails', 0);
    const text = kind === 'failover'
      ? `الاستضافة ${fromName} وقعت، اتنقلنا تلقائيًا إلى ${target.name}`
      : `الاستضافة ${target.name} رجعت، رجعنا لها تلقائيًا`;
    alert(text); commit();
    const stats = heal();
    if (kind === 'failover') { stats.failovers++; stats.sendFailovers++; }
    else { stats.failbacks++; stats.sendFailbacks++; }
    stats.failbackTarget = null; stats.failbackStable = 0;
    stats.lastMove = { from, to, kind, via:'send', at: new Date().toISOString() };
    store.set('heal', stats); log(kind, { from, to, via:'send' });
    await broadcastState(fetchFn, { evaluate:false });
    return stats.lastMove;
  }
  async function evaluateFromSend(fetchFn, results) {
    const acked = (id) => results[id] === 200;
    // Any protocol answer below 500 (incl. 409 diverged / 401 token)
    // proves the copy is up; exception/timeout/429/5xx proves it is not
    // serving (Cloudflare quota answers 429/500 before our code runs).
    const responded = (id) => typeof results[id] === 'number'
      && results[id] < 500 && results[id] !== 429;
    const active = activeHosting();
    if (active.id !== selfId && !responded(active.id)) {
      const candidate = HOSTINGS.find(h => h.id === selfId || acked(h.id));
      if (candidate && candidate.id !== active.id)
        return switchActive(fetchFn, candidate.id, 'failover');
      log('send-failover-none', { active: active.id }); // nobody acked: stay
      return null;
    }
    const higher = HOSTINGS.find(h => h.rank < active.rank
      && (h.id === selfId || acked(h.id)));
    const stats = heal();
    if (!higher) {
      if (stats.failbackTarget) { stats.failbackTarget = null; stats.failbackStable = 0; store.set('heal', stats); }
      return null;
    }
    if (stats.failbackTarget === higher.id) stats.failbackStable++;
    else { stats.failbackTarget = higher.id; stats.failbackStable = 1; }
    store.set('heal', stats);
    if (stats.failbackStable >= 2)
      return switchActive(fetchFn, higher.id, 'failback');
    return null;
  }
  async function broadcastState(fetchFn, opts2 = {}) {
    const payload = opts2.payload
      ?? { ...version(), state: stateOf(), ...(opts2.force ? { force:true } : {}) };
    const results = {};
    await Promise.all(peers().map(async h => {
      const started = Date.now();
      try {
        const r = await fetchFn(h.base + '/v1/sync/push', { method:'POST',
          headers: authHeaders(), body: JSON.stringify(payload),
          signal: AbortSignal.timeout(broadcastTimeoutMs) });
        results[h.id] = r.status;
        const up = r.status < 500 && r.status !== 429;
        rememberHealth(h.id, up, { status:r.status,
          reason: up ? null : 'HTTP ' + r.status, latencyMs: Date.now() - started });
      } catch (e) {
        results[h.id] = String(e?.message ?? e).slice(0, 60);
        rememberHealth(h.id, false, { status:null, reason:results[h.id],
          latencyMs: Date.now() - started });
      }
    }));
    const acks = Object.values(results).filter(v => v === 200).length;
    const lagging = Object.keys(results).filter(id => results[id] !== 200);
    const stats = heal(); stats.syncPushes++; stats.syncAcks += acks;
    stats.lastSync = { at: new Date().toISOString(), seq: payload.seq, hash: payload.hash,
      acks, total: peers().length, lagging };
    store.set('heal', stats);
    if (opts2.evaluate !== false) await evaluateFromSend(fetchFn, results);
    return results;
  }
  // Background broadcast queue (Bonto 502 fix): the change reply returns
  // immediately; broadcasts run serialized in the background so seq order
  // and failover evaluation never interleave. The first queued broadcast
  // starts synchronously (peer fetches initiated before the reply is
  // sent); later ones chain. Errors are caught + logged, never thrown
  // into the request. ctx.waitUntil (Cloudflare/Supabase wrappers) keeps
  // the runtime alive until the queue drains; Node hostings just run on.
  let syncChain = null;
  let waitUntilFn = typeof opts.waitUntil === 'function' ? opts.waitUntil : null;
  function queueBroadcast(fetchFn, opts2 = {}) {
    const payload = { ...version(), state: stateOf(),
      ...(opts2.force ? { force:true } : {}) }; // captured at commit time
    const run = () => broadcastState(fetchFn, { ...opts2, payload })
      .catch(e => { log('broadcast-error', { error: String(e?.message ?? e).slice(0, 120) }); });
    const p = syncChain ? syncChain.then(run, run) : run();
    syncChain = p;
    p.then(() => { if (syncChain === p) syncChain = null; });
    try { waitUntilFn?.(p); } catch { /* runtime without waitUntil: Node keeps running */ }
    return { queued:true, background:true, seq: payload.seq, hash: payload.hash,
      targets: peers().map(h => h.id),
      skippedPlaceholder: HOSTINGS.filter(h => h.id !== selfId && isPlaceholder(h)).map(h => h.id) };
  }
  const flushSync = () => syncChain ?? Promise.resolve();

  let ticking = false;
  // MANUAL repair cycle only (explicit /v1/self-heal/tick or
  // /v1/failover-check; never on a timer, never opportunistic, never at
  // boot): repair corrupt state, probe all copies in parallel,
  // anti-entropy sync (adopt newer / majority, push to lagging), instant
  // failover if active is down, failback after 2 stable manual ticks.
  async function tick(fetchFn = fetch) {
    if (ticking) return { ok:true, skipped:true, messageAr:'فحص شغال أصلًا' };
    ticking = true;
    const stats = heal(); stats.ticks++; stats.lastTickAt = new Date().toISOString();
    let repaired = 0, moved = null;
    try {
      if (!validState(stateOf())) { // system itself fell: restore newest good copy
        const good = [...store.get('snapshots')].reverse().find(x => validState(x.state));
        if (good) { applyState(good.state, good.seq); repaired++; stats.repairs++; stats.rollbacks++;
          log('self-heal-rollback', { seq: good.seq }); }
        else { store.set('active','cloudflare'); for (const k of ['builds','edits','alerts']) store.set(k, []);
          repaired++; stats.repairs++; }
      }
      const hostings = await probeAll(fetchFn);
      if (selfId) { const me = hostings.find(h => h.id === selfId);
        if (me) { me.up = true; me.stateAr = 'شغالة'; } } // this copy is running: it is up
      const up = new Set(hostings.filter(h => h.up).map(h => h.id));

      // Anti-entropy: compare seq+hash with every reachable peer.
      const peerStates = [];
      await Promise.all(peers().filter(h => up.has(h.id)).map(async h => {
        try {
          const r = await fetchFn(h.base + '/v1/sync/state', { headers: authHeaders(),
            signal: AbortSignal.timeout(broadcastTimeoutMs) });
          if (!r.ok) return;
          const j = await r.json().catch(() => null);
          if (j && Number.isInteger(j.seq) && validState(j.state) && hashState(j.state) === j.hash)
            peerStates.push({ id: h.id, seq: j.seq, hash: j.hash, state: j.state });
        } catch { /* unreachable peer: failover logic below handles it */ }
      }));
      const mySeq = store.get('seq'), myHash = hashState(stateOf());
      const newer = peerStates.filter(x => x.seq > mySeq).sort((a,b) => b.seq - a.seq);
      if (newer.length) { // a peer is ahead: adopt it, then heal the rest
        applyState(newer[0].state, newer[0].seq); repaired++; stats.repairs++;
        log('sync-adopt', { from: newer[0].id, seq: newer[0].seq });
        await broadcastState(fetchFn, { evaluate:false });
      } else {
        const sameSeq = peerStates.filter(x => x.seq === mySeq && x.hash !== myHash);
        const counts = {};
        for (const x of sameSeq) counts[x.hash] = (counts[x.hash] ?? 0) + 1;
        const majority = sameSeq.find(x => counts[x.hash] >= 2
          && counts[x.hash] > peerStates.filter(y => y.seq === mySeq && y.hash === myHash).length);
        if (majority) { applyState(majority.state, majority.seq); repaired++; stats.repairs++;
          log('sync-majority', { hash: majority.hash });
          await broadcastState(fetchFn, { force:true, evaluate:false }); }
        else if (peerStates.some(x => x.seq < mySeq))
          await broadcastState(fetchFn, { evaluate:false }); // we are ahead: push to lagging
        else if (sameSeq.length) { // same seq, different hash: only the
          // plurality hash may overwrite, otherwise wait to adopt majority
          const selfSupport = 1 + peerStates.filter(y => y.seq === mySeq && y.hash === myHash).length;
          if (selfSupport >= Math.max(...Object.values(counts)))
            await broadcastState(fetchFn, { force:true, evaluate:false });
        }
      }

      // Failover / failback on the (possibly just-synced) active hosting.
      const active = activeHosting();
      if (!up.has(active.id)) {
        const target = HOSTINGS.find(h => h.id !== active.id && up.has(h.id));
        if (target) {
          store.set('active', target.id); moved = { from: active.id, to: target.id, kind:'failover' };
          stats.failovers++; stats.failbackTarget = null; stats.failbackStable = 0;
          const text = `الاستضافة ${active.name} وقعت، اتنقلنا تلقائيًا إلى ${target.name}`;
          alert(text); commit(); log('failover', moved);
          await broadcastState(fetchFn, { evaluate:false });
        } else alert('كل الاستضافات واقعة');
      } else {
        const higher = HOSTINGS.find(h => h.rank < active.rank && up.has(h.id));
        if (higher) {
          if (stats.failbackTarget === higher.id) stats.failbackStable++;
          else { stats.failbackTarget = higher.id; stats.failbackStable = 1; }
          if (stats.failbackStable >= 2) {
            store.set('active', higher.id);
            moved = { from: active.id, to: higher.id, kind:'failback' };
            stats.failbacks++; stats.failbackTarget = null; stats.failbackStable = 0;
            const text = `الاستضافة ${higher.name} رجعت، رجعنا لها تلقائيًا`;
            alert(text); commit(); log('failback', moved);
            await broadcastState(fetchFn, { evaluate:false });
          }
        } else { stats.failbackTarget = null; stats.failbackStable = 0; }
      }
      store.set('heal', stats);
      const v = version();
      return { ok:true, ticks: stats.ticks, hostingsUp: up.size, hostingsTotal: HOSTINGS.length,
        active: store.get('active'), seq: v.seq, hash: v.hash, repaired, moved,
        messageAr: moved ? `اتنقلنا تلقائيًا إلى ${HOSTINGS.find(h=>h.id===moved.to).name}`
          : `فحص التعافي خلص: ${up.size} من ${HOSTINGS.length} شغالة` };
    } finally { ticking = false; }
  }
  // Periodic self-heal is abolished (change-only): kept as a no-op so
  // existing hosting wrappers calling startSelfHeal() stay valid and
  // consume zero quota. Returns false = no timer, no boot probe.
  function startSelfHeal() { return false; }
  function stopSelfHeal() { /* nothing periodic to stop */ }

  function summary(hostings) {
    const real = hostings.filter(h => !h.placeholder);
    const up = real.filter(h => h.up).length;
    const known = real.filter(h => h.known).length;
    const unknown = real.length - known;
    const downKnown = known - up;
    const active = activeHosting();
    const activeRow = hostings.find(h => h.id === active.id);
    const activeUp = activeRow?.up === true;
    const activeKnown = activeRow?.known === true;
    const unseenAlerts = store.get('alerts').filter(a => !a.seen).length;
    const messageAr = activeKnown && !activeUp
      ? `الاستضافة الشغالة (${active.name}) واقفة — انقل بضغطة واحدة`
      : up === real.length ? 'كل حاجة شغالة'
      : unknown > 0 && downKnown === 0
        ? `الشغل شغال على ${active.name}، وحالة ${unknown} استضافة لسه مش معروفة (مفيش فحص دوري)`
        : `الشغل شغال على ${active.name}، وفيه ${downKnown} استضافة واقفة${unknown ? ` و${unknown} مش معروفة` : ''} (آخر حالة معروفة)`;
    return { allGood: activeUp && up === real.length, messageAr,
      active: active.id, activeName: active.name, activeUp, activeKnown,
      hostingsUp: up, hostingsDown: downKnown, hostingsKnown: known,
      hostingsUnknown: unknown, hostingsPlaceholder: hostings.length - real.length,
      hostingsTotal: HOSTINGS.length,
      appsTotal: APPS.length, unseenAlerts };
  }

  async function handleInner(request, fetchFn = fetch) {
    const url = new URL(request.url);
    const p = url.pathname.replace(/\/+$/, '') || '/';
    const method = request.method;

    if (method === 'OPTIONS') return new Response(null, { status:204, headers:CORS });

    // Change-only: handling a request never probes peers and never
    // ticks. Outbound peer traffic happens only on a real change
    // (broadcast), an explicit manual transfer/tick, or not at all.

    if (p === '/' || p === '/health') {
      if (method !== 'GET' && method !== 'HEAD') return json({ ok:false, error:'method not allowed', messageAr:'الطريقة دي مش مسموحة هنا' }, 405);
      return json({ ok:true, service:'3mac', active: store.get('active'),
        hostingsTotal: HOSTINGS.length, appsTotal: APPS.length,
        ...version(), messageAr:'الخدمة شغالة' });
    }

    if (p === '/v1/status' && method === 'GET') {
      const etag = statusEtag();
      const cached = notModified(request, etag);
      if (cached) return cached; // unchanged: 304, no body
      const hostings = lastKnownHostings(); // zero outbound: app may poll freely
      const s = summary(hostings);
      return json({ ok:true, probeFree:true, syncMode:'change-only',
        checkedAt: checkedAt(hostings),
        active: s.active, activeName: s.activeName, summary: s, apps: APPS,
        appsLiveConfirmedAt: APPS_LIVE_CONFIRMED_AT, appsBuildDataStale: true,
        builds: store.get('builds').slice(-20),
        edits: store.get('edits').slice(-50),
        hostings, alerts: store.get('alerts').filter(a => !a.seen),
        ...version(), heal: heal(), messageAr: s.messageAr }, 200, { etag });
    }

    if (p === '/v1/hostings' && method === 'GET') {
      const etag = statusEtag();
      const cached = notModified(request, etag);
      if (cached) return cached;
      const hostings = lastKnownHostings(); // zero outbound, last-known only
      const s = summary(hostings);
      return json({ ok:true, probeFree:true, syncMode:'change-only',
        checkedAt: checkedAt(hostings),
        active: s.active, activeName: s.activeName, summary: s, hostings,
        messageAr: s.messageAr }, 200, { etag });
    }

    // Apps resolve where to talk: active first, then ranked fallbacks (9).
    if (p === '/v1/active' && method === 'GET') {
      const active = activeHosting();
      const fallbacks = HOSTINGS.filter(h => h.id !== active.id)
        .map(h => ({ id:h.id, name:h.name, base:h.base, rank:h.rank }));
      return json({ ok:true, active: active.id, activeName: active.name,
        base: active.base, fallbacks,
        messageAr:`الشغل شغال دلوقتي على ${active.name}` });
    }

    if (p === '/v1/builds' && method === 'GET')
      return json({ ok:true, builds: store.get('builds').slice(-20),
        messageAr:'آخر البناءات' });

    if (p === '/v1/builds' && method === 'POST') {
      if (!authed(request)) return unauthorized();
      const b = await request.json().catch(() => null);
      const app = APPS.find(a => a.id === b?.app || a.name === b?.app);
      const result = cleanText(b?.result, 30).toLowerCase();
      if (!app || !BUILD_RESULTS.includes(result))
        return json({ ok:false, error:'app+result required',
          apps: APPS.map(a => a.id), results: BUILD_RESULTS,
          messageAr:'لازم اسم تطبيق صح ونتيجة صح' }, 400);
      const number = Number.isInteger(b.number) && b.number >= 0 ? b.number : null;
      const failedStep = cleanText(b.failedStep, 120) || null;
      const builds = store.get('builds');
      builds.push({ app: app.id, appName: app.name, number, result, failedStep,
        at: new Date().toISOString() });
      store.set('builds', builds.slice(-200));
      const text = `بناء ${app.name} رقم ${number ?? '?'}: ${result === 'success' ? 'نجح' : result}${failedStep ? ' — وقف عند ' + failedStep : ''}`;
      alert(text); commit();
      const synced = queueBroadcast(fetchFn);
      return json({ ok:true, count: builds.length, ...version(), synced, messageAr: text });
    }

    const shotMatch = p.match(/^\/v1\/edit-requests\/(\d+)\/screenshot$/);
    if (shotMatch && method === 'GET') {
      const shots = store.get('editShots') || {};
      const shot = shots[shotMatch[1]];
      if (!shot) return json({ ok:false, error:'no screenshot',
        messageAr:'مفيش صورة محفوظة لطلب التعديل ده على الاستضافة دي' }, 404);
      return json({ ok:true, number: Number(shotMatch[1]), screenshot: shot,
        messageAr:'صورة طلب التعديل' });
    }
    if (p === '/v1/edit-requests' && method === 'GET')
      return json({ ok:true, edit_requests: store.get('edits'),
        messageAr:'طلبات التعديل' });

    if (p === '/v1/edit-requests' && method === 'POST') {
      if (!authed(request)) return unauthorized();
      const b = await request.json().catch(() => null);
      const text = cleanText(b?.text ?? b?.title, 500);
      if (!text) return json({ ok:false, error:'text required',
        messageAr:'اكتب التعديل المطلوب الأول' }, 400);
      const edits = store.get('edits');
      const number = edits.reduce((m, e) => Math.max(m, e.number ?? 0), 0) + 1;
      // طلب محمود ١ يناير ٢٠٢٧: علامات الصح (تنفيذ/دمج/نشر/بناء) لازم
      // تتحفظ وتظهر، كانت بتترمي هنا. بنحفظ steps المختارة بس من الأربعة
      // المعروفين، وsteps كل مستطيل، من غير الصورة.
      const STEP_KEYS = ['implement', 'merge', 'deploy', 'build'];
      const cleanSteps = (s) => Object.fromEntries(
        STEP_KEYS.filter(k => s && s[k]).map(k => [k, true]));
      const rectangles = Array.isArray(b?.rectangles)
        ? b.rectangles.slice(0, 50).map(r => ({
            number: r?.number ?? null, note: cleanText(r?.note, 500),
            steps: cleanSteps(r?.steps),
          }))
        : [];
      // الصورة منفصلة عن edits المتزامنة: حجمها كبير ولو دخلت التزامن
      // هتتقل كل نسخة. بتتحفظ محليًا على الاستضافة اللي استقبلت الطلب
      // بحد 1.5MB وآخر 20 صورة، وتتقرأ من /v1/edit-requests/<n>/screenshot
      const shot = typeof b?.screenshot === 'string' && b.screenshot.length <= 1500000
        ? b.screenshot : null;
      if (shot) {
        const shots = store.get('editShots') || {};
        shots[number] = shot;
        for (const k of Object.keys(shots).sort((a, c) => a - c).slice(0, -20))
          delete shots[k];
        store.set('editShots', shots);
      }
      edits.push({ number, text, status:'جديد', at: new Date().toISOString(),
        app: cleanText(b?.app, 50) || null, steps: cleanSteps(b?.steps),
        rectangles, hasScreenshot: !!shot });
      store.set('edits', edits.slice(-200));
      alert(`طلب تعديل جديد رقم ${number}: ${text}`); commit();
      const synced = queueBroadcast(fetchFn);
      return json({ ok:true, number, ...version(), synced,
        messageAr:`اتسجل طلب التعديل رقم ${number}` });
    }

    if (p === '/v1/edit-requests/status' && method === 'POST') {
      if (!authed(request)) return unauthorized();
      const b = await request.json().catch(() => null);
      const edits = store.get('edits');
      const edit = edits.find(e => e.number === b?.number);
      if (!edit || !EDIT_STATUSES.includes(b?.status))
        return json({ ok:false, error:'number+status required', statuses: EDIT_STATUSES,
          messageAr:'لازم رقم تعديل موجود وحالة صح' }, 400);
      edit.status = b.status;
      store.set('edits', edits);
      alert(`التعديل رقم ${edit.number} بقى: ${edit.status}`); commit();
      const synced = queueBroadcast(fetchFn);
      return json({ ok:true, number: edit.number, status: edit.status, ...version(), synced,
        messageAr:`التعديل رقم ${edit.number} بقى: ${edit.status}` });
    }

    // Internal sync from another hosting instance (no re-broadcast).
    if (p === '/v1/transfer-sync' && method === 'POST') {
      if (!internalAuthed(request)) return internalUnauthorized();
      const body = await request.json().catch(() => null);
      const target = HOSTINGS.find(h => h.id === body?.to);
      if (!target) return json({ ok:false, error:'unknown hosting',
        messageAr:'الاستضافة دي مش موجودة في القائمة' }, 400);
      const from = store.get('active');
      store.set('active', target.id); store.set('fails', 0); commit();
      log('transfer-sync', { from, to: target.id });
      return json({ ok:true, from, to: target.id,
        messageAr:`اتزامنّا على ${target.name}` });
    }

    // One-tap transfer: POST {to:"bonto"} — probe target first; switch only if
    // up, otherwise stay exactly where we are + alert. Already there = safe no-op.
    if (p === '/v1/transfer' && method === 'POST') {
      if (!authed(request)) return unauthorized();
      const body = await request.json().catch(() => null);
      const target = HOSTINGS.find(h => h.id === body?.to);
      if (!target) return json({ ok:false, error:'unknown hosting',
        hostings: HOSTINGS.map(h => h.id),
        messageAr:'اختار استضافة من القائمة' }, 400);
      const from = store.get('active');
      if (isPlaceholder(target))
        return json({ ok:false, from, to: target.id, error:'not ready',
          messageAr:`${target.name} لسه مش جاهزة، فضلنا على ${activeHosting().name}` }, 502);
      if (target.id === from)
        return json({ ok:true, already:true, from, to: target.id, base: target.base,
          messageAr:`إحنا أصلًا على ${target.name}، مفيش نقل` });
      const check = await probe(target, fetchFn);
      if (!check.up) {
        const messageAr = `النقل إلى ${target.name} فشل: واقفة، فضلنا على ${activeHosting().name} زي ما إحنا`;
        alert(messageAr);
        log('transfer-failed', { from, to: target.id, reason: check.reason ?? check.status });
        return json({ ok:false, from, to: target.id,
          reason: check.reason ?? check.status, messageAr }, 502);
      }
      store.set('active', target.id); store.set('fails', 0);
      const messageAr = `اتنقلنا من ${HOSTINGS.find(h => h.id === from)?.name ?? from} إلى ${target.name}`;
      alert(messageAr); commit();
      log('transfer', { from, to: target.id });
      // evaluate:false — a manual transfer must not be undone by failback.
      const synced = queueBroadcast(fetchFn, { evaluate:false });
      return json({ ok:true, from, to: target.id, base: target.base, synced, messageAr });
    }

    // Manual failover check (explicit call only, never periodic): probes
    // once and moves instantly if the active hosting is confirmed down.
    // Day-to-day failover is send-driven inside broadcastState.
    if (p === '/v1/failover-check' && method === 'POST') {
      if (!authed(request)) return unauthorized();
      const before = store.get('active');
      const result = await tick(fetchFn);
      const moved = result.moved?.kind === 'failover';
      if (!moved && result.hostingsUp === 0)
        return json({ ok:false, moved:false, error:'all down', ...result,
          messageAr:'كل الاستضافات واقعة' }, 502);
      return json({ ok:true, ...result, moved, from: before, to: store.get('active'),
        base: activeHosting().base,
        messageAr: moved ? result.messageAr : `${activeHosting().name} شغالة` });
    }

    // ---- self-healing sync / rollback endpoints (auth like every write) ----
    if (p === '/v1/sync/state' && method === 'GET') {
      if (!internalAuthed(request)) return internalUnauthorized();
      return json({ ok:true, ...version(), state: stateOf(),
        snapshots: store.get('snapshots').map(x => ({ seq:x.seq, hash:x.hash, at:x.at })),
        messageAr:'حالة النسخة دي' });
    }
    if (p === '/v1/sync/push' && method === 'POST') {
      if (!internalAuthed(request)) return internalUnauthorized();
      const b = await request.json().catch(() => null);
      if (!b || !Number.isInteger(b.seq) || b.seq < 0 || !validState(b.state)
          || hashState(b.state) !== b.hash)
        return json({ ok:false, error:'invalid state', ...version(),
          messageAr:'الحالة المبعوتة مش سليمة، فضلنا على نسختنا' }, 400);
      const mySeq = store.get('seq'), myHash = hashState(stateOf());
      if (b.seq < mySeq || (b.seq === mySeq && b.hash !== myHash && b.force !== true))
        return json({ ok:false, error:'stale or conflict', ...version(),
          messageAr:'نسختنا أحدث أو مختلفة، محتاجة مزامنة' }, 409);
      if (b.seq > mySeq || (b.seq === mySeq && b.hash !== myHash)) {
        applyState(b.state, b.seq); log('sync-push', { seq:b.seq }); }
      return json({ ok:true, ack:true, ...version(), messageAr:'استلمنا وبقينا زي بعض' });
    }
    if (p === '/v1/self-heal' && method === 'GET')
      return json({ ok:true, ...version(), heal: heal(),
        snapshots: store.get('snapshots').length,
        tickIntervalMs, periodicChecks:false, syncMode:'change-only',
        backgroundSync:true, broadcastTimeoutMs,
        skippedPlaceholder: HOSTINGS.filter(isPlaceholder).map(h => h.id),
        hostingsKnown: lastKnownHostings().filter(h => h.known).length,
        messageAr:'التعافي بالمزامنة عند التغيير بس، مفيش فحص دوري' });
    if (p === '/v1/self-heal/tick' && method === 'POST') {
      if (!authed(request)) return unauthorized();
      return json(await tick(fetchFn));
    }
    // Rollback: restore a good snapshot as a NEW version, broadcast to all 9 peers.
    if (p === '/v1/rollback' && method === 'POST') {
      if (!authed(request)) return unauthorized();
      const b = await request.json().catch(() => null);
      const snaps = store.get('snapshots').filter(x => validState(x.state));
      const target = Number.isInteger(b?.seq)
        ? snaps.find(x => x.seq === b.seq) : snaps[snaps.length - 1];
      if (!target) return json({ ok:false, error:'no snapshot',
        messageAr:'مفيش نسخة سليمة نرجع لها' }, 404);
      const fromSeq = store.get('seq');
      applyState(target.state, fromSeq + 1);
      const stats = heal(); stats.rollbacks++; store.set('heal', stats);
      const messageAr = `رجعنا لنسخة رقم ${target.seq} وبعتناها لكل النسخ`;
      alert(messageAr); log('rollback', { fromSeq, toSeq: target.seq });
      const synced = queueBroadcast(fetchFn);
      return json({ ok:true, fromSeq, restoredSeq: target.seq, ...version(), synced, messageAr });
    }

    if (p === '/v1/alerts' && method === 'GET')
      return json({ ok:true, alerts: store.get('alerts').filter(a => !a.seen),
        messageAr:'التنبيهات الجديدة' });
    if (p === '/v1/alerts/seen' && method === 'POST') {
      if (!authed(request)) return unauthorized();
      store.set('alerts', store.get('alerts').map(a => ({ ...a, seen:true })));
      commit(); const synced = queueBroadcast(fetchFn);
      return json({ ok:true, ...version(), synced, messageAr:'تمام، التنبيهات اتشافت' });
    }
    if (p === '/v1/log' && method === 'GET') {
      if (!authed(request)) return unauthorized();
      return json({ ok:true, log: store.get('log').slice(-100), messageAr:'السجل' });
    }

    const known = ['/v1/status','/v1/hostings','/v1/active','/v1/builds',
      '/v1/edit-requests','/v1/edit-requests/status','/v1/transfer',
      '/v1/transfer-sync','/v1/failover-check','/v1/alerts','/v1/alerts/seen','/v1/log',
      '/v1/sync/state','/v1/sync/push','/v1/self-heal','/v1/self-heal/tick','/v1/rollback'];
    if (known.includes(p))
      return json({ ok:false, error:'method not allowed', messageAr:'الطريقة دي مش مسموحة هنا' }, 405);
    return json({ ok:false, error:'not found', path:p, messageAr:'الصفحة دي مش موجودة' }, 404);
  }
  // Top-level guard: a handler error answers 500 JSON, never a crashed
  // process / hung socket that a gateway turns into 502 (Bonto).
  async function handle(request, fetchFn = fetch, ctx = null) {
    if (ctx && typeof ctx.waitUntil === 'function')
      waitUntilFn = ctx.waitUntil.bind(ctx);
    try { return await handleInner(request, fetchFn); }
    catch (e) {
      try { log('handle-error', { error: String(e?.message ?? e).slice(0, 120) }); } catch {}
      return json({ ok:false, error:'internal', messageAr:'حصل خطأ داخلي، جرّب تاني' }, 500);
    }
  }
  return { handle, store, tick, startSelfHeal, stopSelfHeal, version, stateOf, flushSync };
}
