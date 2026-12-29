// Atta: one 3Mac copy on Node — app server (Dart JS + SQLite) with SQL
// change capture for replication, wired into the unified core.
// Proof target: the same Mac3Store that runs in Cloudflare's Durable
// Object runs unchanged on WASM SQLite (worker_harness already proves
// 54/0); here every mutating statement is also recorded to repl_log so
// the active writer can broadcast it to the other 9 copies.
// Supabase Edge: node:sqlite unknown to bundler -> sql.js WASM SQLite.
async function openDb(opts){
  let init = opts.initSqlJs;
  if(!init){ const m = await import('npm:sql.js@1.13.0'); init = m.default ?? m; }
  let cfg = opts.sqlJsConfig;
  if(!cfg){ const r = await fetch('https://unpkg.com/sql.js@1.13.0/dist/sql-wasm.wasm');
    if(!r.ok) throw new Error('sql-wasm fetch '+r.status);
    cfg = { wasmBinary: new Uint8Array(await r.arrayBuffer()) }; }
  const SQL = await init(cfg);
  const raw = new SQL.Database();
  const norm = p => p===undefined?null:(typeof p==='boolean'?(p?1:0):p);
  return {
    exec(sql){ raw.exec(sql); },
    prepare(sql){ return {
      all(...params){ const st=raw.prepare(sql); try{ st.bind(params.map(norm)); const rows=[]; while(st.step()) rows.push(st.getAsObject()); return rows; } finally{ st.free(); } },
      get(...params){ return this.all(...params)[0]; },
      run(...params){ const st=raw.prepare(sql); try{ st.bind(params.map(norm)); st.step(); } finally{ st.free(); }
        const changes=raw.getRowsModified();
        let lastInsertRowid=0; const st2=raw.prepare('SELECT last_insert_rowid() AS id'); try{ if(st2.step()) lastInsertRowid=st2.getAsObject().id; } finally{ st2.free(); }
        return { changes, lastInsertRowid }; },
    }; },
  };
}
globalThis.self = globalThis; // dart2js async scheduler
const { Mac3Store } = await import('./do.mjs');
import { makeUnified } from './unified_core.mjs';

const MUTATING = /^\s*(INSERT|UPDATE|DELETE|REPLACE)\b/i;
const SKIP_TABLE = /\b(repl_log|repl_meta|schema_meta|sqlite_sequence)\b/i;

export async function makeWasmCopy(opts = {}) {
  const db = await openDb(opts);
  db.exec(`CREATE TABLE IF NOT EXISTS repl_log(
    seq INTEGER PRIMARY KEY, sql TEXT NOT NULL, params TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS repl_meta(k TEXT PRIMARY KEY, v TEXT)`);
  let capturing = true;      // off while replaying / booting DDL
  let pending = [];          // events captured since last broadcast
  const appliedSeq = () => {
    const r = db.prepare(
      "SELECT coalesce(max(seq),0) AS n FROM repl_log").get();
    return Number(r.n);
  };
  const record = (query, params) => {
    if (!capturing || !MUTATING.test(query) || SKIP_TABLE.test(query)) return;
    const seq = appliedSeq() + 1;
    db.prepare('INSERT INTO repl_log(seq,sql,params) VALUES(?,?,?)')
      .run(seq, query, JSON.stringify(params));
    pending.push({ seq, sql: query, params });
  };
  // Capture inserts into repl_log would clobber last_insert_rowid(),
  // which the Dart bridge reads after every INSERT: remember the real
  // rowid of the last app insert and answer that query from memory.
  let lastAppRowId = 0;
  const sql = {
    exec(query, ...params) {
      if (/last_insert_rowid\(\)/i.test(query)) {
        const rows = [{ id: lastAppRowId }];
        return { toArray: () => rows, one: () => rows[0], rowsWritten: 0 };
      }
      const stmt = db.prepare(query);
      if (/^\s*(SELECT|WITH|PRAGMA)/i.test(query)) {
        const rows = stmt.all(...params);
        return { toArray: () => rows, one: () => rows[0], rowsWritten: 0 };
      }
      const info = stmt.run(...params);
      if (/^\s*INSERT\b/i.test(query) && !SKIP_TABLE.test(query))
        lastAppRowId = Number(info.lastInsertRowid);
      if (Number(info.changes) > 0) record(query, params);
      return { toArray: () => [], one: () => ({}),
        rowsWritten: Number(info.changes) };
    },
  };
  const ctx = {
    storage: { sql, transactionSync(fn) {
      db.exec('BEGIN');
      try { const r = fn(); db.exec('COMMIT'); return r; }
      catch (e) { db.exec('ROLLBACK'); throw e; } } },
    acceptWebSocket() {}, getWebSockets: () => [],
  };
  const store = new Mac3Store(ctx, opts.env ?? {}, { fetchFn: opts.fetchFn });
  // Boot DDL + schema stamp must not replicate: each copy boots its own.
  capturing = false;
  store.fetch(new Request('http://local/healthz')).catch(() => {});
  capturing = true; pending = [];

  const repl = {
    appliedSeq,
    pending: () => pending.slice(),
    clearPending: () => { pending = []; },
    // Replay in order; duplicates are no-ops; a gap refuses everything.
    apply(events) {
      const sorted = [...events].sort((a, b) => a.seq - b.seq);
      let applied = 0, duplicates = 0;
      capturing = false;
      try {
        db.exec('BEGIN');
        for (const ev of sorted) {
          const cur = appliedSeq();
          if (ev.seq <= cur) { duplicates++; continue; }
          if (ev.seq !== cur + 1)
            throw new Error(`repl gap: have ${cur}, got ${ev.seq}`);
          db.prepare(ev.sql).run(...(ev.params ?? []));
          db.prepare('INSERT INTO repl_log(seq,sql,params) VALUES(?,?,?)')
            .run(ev.seq, ev.sql, JSON.stringify(ev.params ?? []));
          applied++;
        }
        db.exec('COMMIT');
      } catch (e) { try { db.exec('ROLLBACK'); } catch {} throw e; }
      finally { capturing = true; }
      return { applied, duplicates, appliedSeq: appliedSeq() };
    },
    // Catch-up snapshot: full repl_log tail for a lagging/new copy.
    eventsSince(seq) {
      return db.prepare(
        'SELECT seq,sql,params FROM repl_log WHERE seq>? ORDER BY seq')
        .all(seq).map(r => ({ seq: r.seq, sql: r.sql,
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

  let unified;
  let wasActive = false;
  unified = makeUnified({ ...opts, repl, onBecomeActive: reboot,
    // Re-install this copy's DB bridge before each call: dart.js keeps it
    // in a global, which only matters when several copies share one
    // process (tests); real hostings are separate processes.
    appHandler: (request) => {
      const nowActive = unified.isActive();
      if (nowActive && !wasActive) reboot();
      wasActive = nowActive;
      store.installBridge(); return store.fetch(request);
    } });
  // Boot catch-up (2026-12-29): a fresh/ephemeral container copy must
  // pull the DB events it missed before serving its first app request,
  // like the Vercel/Supabase entries already do. Dashboard, health,
  // latest and repl paths never wait for it (and repl paths must not
  // trigger it, or peers probing each other would recurse). A failed
  // pull is not cached: the next app request retries.
  let bootCatchUp = null;
  function ensureCaughtUp(fetchFn = fetch) {
    if (!bootCatchUp)
      bootCatchUp = unified.catchUp(fetchFn)
        .catch(e => ({ ok: false, error: String(e?.message ?? e) }))
        .then(out => { if (!out?.ok) bootCatchUp = null; return out; });
    return bootCatchUp;
  }
  async function handle(request, fetchFn = fetch) {
    const p = new URL(request.url).pathname.replace(/\/+$/, '') || '/';
    const exempt = p === '/' || p === '/health' || p === '/v1/app/latest'
      || p.startsWith('/v1/repl/') || p.startsWith('/dl/')
      || p === '/v1/status' || p === '/v1/hostings'
      || p.startsWith('/v1/self-heal') || p.startsWith('/v1/sync/')
      || p.startsWith('/v1/transfer') || p.startsWith('/v1/alerts')
      || p === '/v1/log' || p === '/v1/failover-check'
      || p === '/v1/rollback';
    if (!exempt) await ensureCaughtUp(fetchFn);
    return unified.handle(request, fetchFn);
  }
  return { ...unified, handle, ensureCaughtUp, store, repl, db, reboot,
    get caughtUp() { return bootCatchUp; } };
}
