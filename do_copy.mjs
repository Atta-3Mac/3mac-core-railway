// Atta: one 3Mac copy inside a Cloudflare Durable Object — the real
// platform entry for cloudflare/cloudflare2/cloudflare3. Web APIs only:
// no node:sqlite, no process.env (the previous generated worker.mjs
// imported node_copy.mjs and could not run on Workers at all).
//
// Mac3Store already speaks the DO interface (ctx.storage.sql.exec ->
// cursor {toArray,one,rowsWritten}, ctx.storage.transactionSync), so
// this wraps the DO's own SQLite with the same SQL-capture replication
// node_copy.mjs does on containers, and persists dashboard state in DO
// KV with the proven defer-flush pattern from worker-durable-fixed2
// (never initiate storage.put inside fetch: the DO output gate would
// hold the response behind it).
globalThis.self = globalThis; // dart2js async scheduler
const { Mac3Store } = await import('./do.mjs');
import { makeUnified } from './unified_core.mjs';

const MUTATING = /^\s*(INSERT|UPDATE|DELETE|REPLACE)\b/i;
const SKIP_TABLE = /\b(repl_log|repl_meta|schema_meta|sqlite_sequence)\b/i;
const CORE_KEYS = ['active', 'builds', 'edits', 'alerts', 'log', 'fails',
  'seq', 'snapshots', 'heal', 'peerHealth'];
const MAX_VALUE_BYTES = 1800000; // under the 2MB DO SQLite value limit

export function makeDoCopy(ctx, env = {}, opts = {}) {
  const rawSql = ctx.storage.sql;
  rawSql.exec(`CREATE TABLE IF NOT EXISTS repl_log(
    seq INTEGER PRIMARY KEY, sql TEXT NOT NULL, params TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS repl_meta(k TEXT PRIMARY KEY, v TEXT)`);
  let capturing = true;      // off while replaying / booting DDL
  let pending = [];          // events captured since last broadcast
  const appliedSeq = () => Number(rawSql.exec(
    'SELECT coalesce(max(seq),0) AS n FROM repl_log').one().n);
  // Capture inserts into repl_log would clobber last_insert_rowid(),
  // which the Dart bridge reads after every INSERT: remember the real
  // rowid of the last app insert (read BEFORE recording) and answer
  // that query from memory.
  let lastAppRowId = 0;
  const sql = {
    exec(query, ...params) {
      if (/last_insert_rowid\(\)/i.test(query)) {
        const rows = [{ id: lastAppRowId }];
        return { toArray: () => rows, one: () => rows[0], rowsWritten: 0 };
      }
      const cur = rawSql.exec(query, ...params);
      const rows = cur.toArray();
      const rowsWritten = cur.rowsWritten ?? 0;
      if (/^\s*INSERT\b/i.test(query) && !SKIP_TABLE.test(query))
        lastAppRowId = Number(rawSql.exec(
          'SELECT last_insert_rowid() AS id').one().id);
      if (capturing && rowsWritten > 0 && MUTATING.test(query)
          && !SKIP_TABLE.test(query)) {
        const seq = appliedSeq() + 1;
        rawSql.exec('INSERT INTO repl_log(seq,sql,params) VALUES(?,?,?)',
          seq, query, JSON.stringify(params));
        pending.push({ seq, sql: query, params });
      }
      return { toArray: () => rows, one: () => rows[0], rowsWritten };
    },
  };
  const wrappedCtx = {
    storage: { sql,
      transactionSync: (fn) => ctx.storage.transactionSync(fn),
      get: (...a) => ctx.storage.get(...a),
      put: (...a) => ctx.storage.put(...a) },
    acceptWebSocket: (ws) => ctx.acceptWebSocket(ws),
    getWebSockets: () => ctx.getWebSockets(),
    waitUntil: (p) => ctx.waitUntil?.(p),
  };
  const store = new Mac3Store(wrappedCtx, env, { fetchFn: opts.fetchFn });
  // Boot DDL + schema stamp must not replicate: each copy boots its own.
  capturing = false;
  store.fetch(new Request('http://local/healthz')).catch(() => {});
  capturing = true; pending = [];

  const repl = {
    appliedSeq,
    pending: () => pending.slice(),
    clearPending: () => { pending = []; },
    // Replay in order; duplicates are no-ops; a gap refuses everything.
    // DO rejects raw BEGIN/COMMIT: transactionSync is the only way.
    apply(events) {
      const sorted = [...events].sort((a, b) => a.seq - b.seq);
      let applied = 0, duplicates = 0;
      capturing = false;
      try {
        ctx.storage.transactionSync(() => {
          for (const ev of sorted) {
            const cur = appliedSeq();
            if (ev.seq <= cur) { duplicates++; continue; }
            if (ev.seq !== cur + 1)
              throw new Error(`repl gap: have ${cur}, got ${ev.seq}`);
            rawSql.exec(ev.sql, ...(ev.params ?? []));
            rawSql.exec('INSERT INTO repl_log(seq,sql,params) VALUES(?,?,?)',
              ev.seq, ev.sql, JSON.stringify(ev.params ?? []));
            applied++;
          }
        });
      } finally { capturing = true; }
      return { applied, duplicates, appliedSeq: appliedSeq() };
    },
    eventsSince(seq) {
      return rawSql.exec(
        'SELECT seq,sql,params FROM repl_log WHERE seq>? ORDER BY seq', seq)
        .toArray().map(r => ({ seq: r.seq, sql: r.sql,
          params: JSON.parse(r.params) }));
    },
  };
  // App logic caches state in memory: after replaying replicated SQL or
  // becoming the writer, re-boot it from the DB before serving writes.
  const reboot = () => {
    capturing = false;
    try { store.installBridge(); globalThis.mac3Boot('{}'); }
    finally { capturing = true; pending = []; }
  };
  const rawApply = repl.apply;
  repl.apply = (events) => { const out = rawApply(events);
    if (out.applied > 0) reboot(); return out; };

  // Dashboard state persisted in DO KV (in-memory alone loses synced
  // seq between isolates — proven live 2026-12-28).
  const data = {}; const dirty = new Map(); let writing = null;
  async function flush() {
    if (writing) return writing;
    writing = (async () => {
      while (dirty.size) {
        const batch = {};
        for (const [k, v] of dirty) {
          let value = JSON.parse(JSON.stringify(v));
          if (k === 'snapshots'
              && JSON.stringify(value).length > MAX_VALUE_BYTES)
            value = value.slice(-2);
          if (k === 'log' && JSON.stringify(value).length > MAX_VALUE_BYTES)
            value = value.slice(-100);
          batch[k] = value;
        }
        dirty.clear();
        try { await ctx.storage.put(batch); }
        catch (e) { // keep dirty for a later retry, never throw into a reply
          for (const [k, v] of Object.entries(batch))
            if (!dirty.has(k)) dirty.set(k, v);
          break;
        }
      }
    })();
    try { await writing; } finally { writing = null; }
  }
  function deferFlush() {
    const p = new Promise(res => setTimeout(res, 0))
      .then(() => flush()).catch(() => {});
    try { ctx.waitUntil?.(p); } catch { /* test harness */ }
    return p;
  }

  let unified = null; let wasActive = false;
  const ready = (ctx.blockConcurrencyWhile
    ? ctx.blockConcurrencyWhile.bind(ctx) : (fn) => fn())(async () => {
    const saved = await ctx.storage.get(CORE_KEYS);
    for (const k of CORE_KEYS) if (saved.has(k)) data[k] = saved.get(k);
    const dashboardStore = {
      get: (k) => data[k],
      set: (k, v) => { data[k] = v; dirty.set(k, v); },
    };
    unified = makeUnified({ ...opts, env, dashboardStore, repl,
      replSecret: opts.replSecret ?? env.MAC3_REPL_SECRET ?? null,
      dashboardToken: opts.dashboardToken ?? env.DASHBOARD_TOKEN ?? null,
      onBecomeActive: reboot,
      appHandler: (request) => {
        const nowActive = unified.isActive();
        if (nowActive && !wasActive) reboot();
        wasActive = nowActive;
        store.installBridge(); return store.fetch(request);
      } });
    deferFlush(); // init writes land after handler return, never gating
  });

  // Boot catch-up (2026-12-29): a fresh Durable Object copy must pull
  // the DB events it missed before serving its first app request, like
  // the Vercel/Supabase entries already do. Dashboard, health, latest
  // and repl paths never wait for it (repl paths must not trigger it,
  // or peers probing each other would recurse). A failed pull is not
  // cached: the next app request retries.
  let bootCatchUp = null;
  function ensureCaughtUp(fetchFn = fetch) {
    if (!bootCatchUp)
      bootCatchUp = unified.catchUp(fetchFn)
        .catch(e => ({ ok: false, error: String(e?.message ?? e) }))
        .then(out => { if (!out?.ok) bootCatchUp = null; return out; });
    return bootCatchUp;
  }
  async function handle(request, fetchFn = fetch) {
    await ready;
    const p = new URL(request.url).pathname.replace(/\/+$/, '') || '/';
    const exempt = p === '/' || p === '/health' || p === '/v1/app/latest'
      || p.startsWith('/v1/repl/') || p.startsWith('/dl/')
      || p === '/v1/status' || p === '/v1/hostings'
      || p.startsWith('/v1/self-heal') || p.startsWith('/v1/sync/')
      || p.startsWith('/v1/transfer') || p.startsWith('/v1/alerts')
      || p === '/v1/log' || p === '/v1/failover-check'
      || p === '/v1/rollback';
    if (!exempt) await ensureCaughtUp(fetchFn);
    const res = await unified.handle(request, fetchFn);
    deferFlush();
    return res;
  }
  return { handle, ensureCaughtUp, ready, flush, repl, store, sql,
    get unified() { return unified; } };
}
