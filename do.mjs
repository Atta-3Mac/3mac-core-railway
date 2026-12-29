// Single-writer Durable Object with real SQLite (72 tables), adapted
// from final15 do.mjs. Bridge: globalThis.__dbv3.exec(sql, paramsJson)
// -> {rows, changes, lastRowid}; transactions via
// ctx.storage.transactionSync (raw BEGIN/COMMIT rejected by DO).
import './dart.js';
import { SCHEMA_SQL } from './schema.mjs';
import { STREAM_PATH, WS_PATH, isOrderMutation, orderFrame, scopeMatches, syncFrame } from './push.mjs';
import { createFcmSender, isInvalidTokenResult } from './fcm.mjs';
import { parseInserts, importData, verifyImport } from './import_data.mjs';
import { installRoadFetch } from './road_fetch.mjs';
import { GithubReleases, RELEASE_APPS } from './github_releases.mjs';

// Schema version gate: v1 = 72-table snapshot, v2 = + idem.ph.
// Boot refuses a DB stamped newer than this code (no silent downgrade),
// heals a partial first boot (idempotent DDL), migrates older stamps
// in one transaction, and stamps schema_meta.dart_schema_version.
export const SCHEMA_VERSION = 2;

// HTTP caching (task8 finding 4). ONLY: /img/* immutable, settings
// lite=1 short cache. Settings default (base64) deliberately NOT
// cached/changed — owner decision pending (parity vs payload).
export function etagFor(body) {
  const s = String(body ?? '');
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return `W/"${s.length}-${h.toString(16)}"`;
}
export function cacheHeadersFor(method, pathname, search, status, body) {
  if (method !== 'GET' || status !== 200) return {};
  if (pathname.startsWith('/img/') || pathname.startsWith('/dl/'))
    return { 'cache-control': 'public, max-age=31536000, immutable', etag: etagFor(body) };
  if (pathname === '/v1/settings' && /(^|[?&])lite=1(&|$)/.test(search ?? ''))
    return { 'cache-control': 'public, max-age=60', etag: etagFor(body) };
  return {};
}
const SCHEMA_MIGRATIONS = {
  2: (sql) => {
    const cols = sql.exec('PRAGMA table_info(idem)').toArray();
    if (cols.length && !cols.some((c) => c.name === 'ph')) {
      sql.exec("ALTER TABLE idem ADD COLUMN ph TEXT NOT NULL DEFAULT ''");
    }
  },
};

export class Mac3Store {
  constructor(ctx, env, opts = {}) {
    this.ctx = ctx;
    this.env = env;
    this.sql = ctx.storage.sql;
    this.booted = false;
    this._fetchFn = opts.fetchFn; // tests only; Workers uses global fetch
    this._fcm = undefined; // undefined=unread, null=not configured
    this._releases = new GithubReleases(
      { fetchFn: opts.fetchFn, env: env ?? {} });
  }

  // FCM secret: env.FCM_SERVICE_ACCOUNT_JSON (Workers secret, set via
  // `wrangler secret put FCM_SERVICE_ACCOUNT_JSON`). Value is parsed
  // in memory only — never logged, never returned.
  fcmSender() {
    if (this._fcm !== undefined) return this._fcm;
    this._fcm = null;
    const raw = this.env?.FCM_SERVICE_ACCOUNT_JSON;
    if (typeof raw === 'string' && raw.trim()) {
      try {
        this._fcm = createFcmSender({
          serviceAccount: JSON.parse(raw), fetchFn: this._fetchFn });
      } catch { this._fcm = null; }
    }
    return this._fcm;
  }
  fcmConfigured() { return this.fcmSender() !== null; }

  // One-time production data import (internal only, no HTTP route):
  // FK-order batches, idempotent by PK, verified counts/money sums.
  importData(sqlText, opts) {
    if (!this.booted) this.boot();
    const rows = parseInserts(sqlText);
    const report = importData(
      { sql: this.sql,
        transactionSync: (fn) => this.ctx.storage.transactionSync(fn) },
      sqlText, opts);
    const verify = verifyImport({ sql: this.sql }, rows);
    return { ...report, verify };
  }

  maxNotifId() {
    try {
      return this.sql.exec(
        'SELECT coalesce(max(id),0) AS n FROM notifications').one().n;
    } catch { return 0; }
  }

  // Send FCM for notifications created by this request only
  // (historical/imported rows are never re-sent). Dead tokens are
  // deleted; every attempt lands in push_log. Never throws.
  async flushPushSince(notifIdBefore) {
    const sender = this.fcmSender();
    if (!sender) return { sent: 0, failed: 0, skipped: 'no_secret' };
    let sent = 0, failed = 0;
    try {
      const notifs = this.sql.exec(
        'SELECT * FROM notifications WHERE id>? ORDER BY id',
        notifIdBefore).toArray();
      for (const n of notifs) {
        const targets = n.user_id != null
          ? this.sql.exec(
              'SELECT uid, token FROM device_tokens WHERE uid=?',
              n.user_id).toArray()
          : n.role
            ? this.sql.exec(
                'SELECT dt.uid AS uid, dt.token AS token ' +
                'FROM device_tokens dt JOIN users u ON u.id=dt.uid ' +
                'WHERE u.role=? AND u.active=1', n.role).toArray()
            : [];
        for (const t of targets) {
          const notification = { title: n.title || '3Mac', body: n.text || '' };
          if (n.image && /^https:\/\//.test(n.image)) {
            notification.image = n.image;
          }
          const r = await sender.sendMessage({
            token: t.token, notification,
            data: { nid: n.id, kind: 'notify' } });
          if (r.ok) sent++; else failed++;
          if (isInvalidTokenResult(r)) {
            this.sql.exec(
              'DELETE FROM device_tokens WHERE uid=? AND token=?',
              t.uid, t.token);
          }
          this.sql.exec(
            'INSERT INTO push_log(uid,role,chan,tok,ok,reason,oid,kind,note,ts) ' +
            'VALUES (?,?,?,?,?,?,?,?,?,?)',
            t.uid, n.role ?? '', 'fcm', String(t.token).slice(0, 40),
            r.ok ? 1 : 0, r.ok ? 'sent' : (r.errorCode ?? 'error'),
            0, 'notify', '', Math.floor(Date.now() / 1000));
        }
      }
    } catch { /* push must never fail the request */ }
    return { sent, failed };
  }

  installBridge() {
    const sql = this.sql;
    const exec = (query, paramsJson) => {
      if (/^\s*(BEGIN|COMMIT|ROLLBACK|END)\b/i.test(query)) {
        throw new Error('raw transaction statements are rejected; use transactionSync');
      }
      const params = paramsJson ? JSON.parse(paramsJson) : [];
      const cur = sql.exec(query, ...params);
      const rows = cur.toArray();
      return {
        rows,
        changes: cur.rowsWritten ?? 0,
        lastRowid: rows.length && rows[0].id != null ? rows[0].id : (this._lastId ?? 0),
      };
    };
    // lastRowid: DO cursor has no lastInsertRowid; read it in same tick.
    const execWithId = (query, paramsJson) => {
      const out = exec(query, paramsJson);
      if (/^\s*INSERT\b/i.test(query)) {
        out.lastRowid = sql.exec('SELECT last_insert_rowid() AS id').one().id;
      }
      return out;
    };
    globalThis.__dbv3 = {
      exec: execWithId,
      execJson: (query, paramsJson) => JSON.stringify(execWithId(query, paramsJson)),
      transaction: (fn) => this.ctx.storage.transactionSync(fn),
    };
  }

  schemaVersion() {
    const meta = this.sql.exec(
      "SELECT count(*) AS n FROM sqlite_master WHERE type='table' " +
      "AND name='schema_meta'").one().n;
    if (!meta) return 0; // fresh or pre-gate imported DB
    const row = this.sql.exec(
      "SELECT v FROM schema_meta WHERE k='dart_schema_version'").toArray()[0];
    const v = row ? Number.parseInt(row.v, 10) : 0;
    return Number.isFinite(v) ? v : 0;
  }

  boot() {
    installRoadFetch(this._fetchFn);
    this.installBridge();
    const stamped = this.schemaVersion();
    if (stamped > SCHEMA_VERSION) {
      throw new Error(
        `schema version gate: DB stamped v${stamped}, code supports ` +
        `v${SCHEMA_VERSION}; refusing to boot (no downgrade)`);
    }
    const before = this.sql.exec(
      "SELECT count(*) AS n FROM sqlite_master WHERE type='table' " +
      "AND name NOT LIKE 'sqlite_%'").one().n;
    this.ctx.storage.transactionSync(() => {
      // Self-repair: idempotent DDL every boot heals a partial first
      // boot and is a no-op on a complete DB. Existing rows untouched.
      for (const stmt of SCHEMA_SQL.split(/;\s*\n/)) {
        const s = stmt.replace(/^--.*$/gm, '').trim()
          .replace(/^CREATE TABLE /i, 'CREATE TABLE IF NOT EXISTS ')
          .replace(/^CREATE UNIQUE INDEX /i, 'CREATE UNIQUE INDEX IF NOT EXISTS ')
          .replace(/^CREATE INDEX /i, 'CREATE INDEX IF NOT EXISTS ');
        if (s) this.sql.exec(s);
      }
      for (let v = Math.max(stamped, 1) + 1; v <= SCHEMA_VERSION; v++) {
        SCHEMA_MIGRATIONS[v]?.(this.sql);
      }
      // Pre-gate DBs (stamped 0, tables present) are v1 by definition:
      // run every migration above current snapshot assumptions too.
      if (stamped === 0) {
        for (let v = 2; v <= SCHEMA_VERSION; v++) {
          SCHEMA_MIGRATIONS[v]?.(this.sql);
        }
      }
      this.sql.exec(
        "INSERT INTO schema_meta(k,v,ts) VALUES ('dart_schema_version',?,?) " +
        'ON CONFLICT(k) DO UPDATE SET v=excluded.v, ts=excluded.ts',
        String(SCHEMA_VERSION), Math.floor(Date.now() / 1000));
    });
    const after = this.sql.exec(
      "SELECT count(*) AS n FROM sqlite_master WHERE type='table' " +
      "AND name NOT LIKE 'sqlite_%'").one().n;
    const result = JSON.parse(globalThis.mac3Boot('{}'));
    this.booted = true;
    console.log('mac3 boot: ' + JSON.stringify(
      { ...result, schema_version: SCHEMA_VERSION, tables: after,
        healed_tables: after - before }));
  }

  async call(method, pathname, query, headers, body) {
    return JSON.parse(await globalThis.mac3Request(
      JSON.stringify({ method, path: pathname, query, headers, body })));
  }

  async whoami(token) {
    if (!token) return null;
    const out = await this.call('GET', '/v1/auth/session', '',
      { authorization: 'Bearer ' + token }, '');
    if (out.status !== 200) return null;
    try { return JSON.parse(out.body).user?.phone ?? 'ok'; } catch { return 'ok'; }
  }

  // Python _ws: one-use ticket (export_tokens kind=ws, 60s) only;
  // the real session token in the URL is rejected. Hello frame shape
  // matches Python: {type,user_id,role,at}.
  takeTicket(ticket) {
    if (!ticket) return null;
    const now = Math.floor(Date.now() / 1000);
    this.sql.exec('DELETE FROM export_tokens WHERE exp<?', now);
    const rows = this.sql.exec(
      'SELECT * FROM export_tokens WHERE token=?', ticket).toArray();
    const row = rows[0];
    if (!row || row.used || row.exp < now || row.kind !== 'ws') return null;
    this.sql.exec('UPDATE export_tokens SET used=1 WHERE token=?', ticket);
    const users = this.sql.exec(
      'SELECT id AS user_id, role FROM users WHERE id=? AND active=1',
      row.uid).toArray();
    return users[0] ?? null;
  }

  async stream(request, url) {
    if ((request.headers.get('upgrade') ?? '').toLowerCase() !== 'websocket') {
      return Response.json({ error: 'upgrade_required', path: WS_PATH },
        { status: 426, headers: { upgrade: 'websocket' } });
    }
    const who = this.takeTicket(url.searchParams.get('ticket') ?? '');
    if (!who) return Response.json({ error: 'unauthorized' }, { status: 401 });
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ user_id: who.user_id, role: who.role });
    server.send(JSON.stringify({ type: 'hello', user_id: who.user_id,
      role: who.role, at: Math.floor(Date.now() / 1000) }));
    return new Response(null, { status: 101, webSocket: client });
  }

  broadcast(frame) {
    const text = JSON.stringify(frame);
    for (const ws of this.ctx.getWebSockets()) {
      try { ws.send(text); } catch { /* dead socket */ }
    }
  }

  maxSyncSeq() {
    try {
      return this.sql.exec(
        'SELECT coalesce(max(seq),0) AS n FROM sync_events').one().n;
    } catch { return 0; }
  }

  broadcastSyncSince(seqBefore) {
    let rows = [];
    try {
      rows = this.sql.exec(
        'SELECT * FROM sync_events WHERE seq>? ORDER BY seq', seqBefore)
        .toArray();
    } catch { return 0; }
    let sent = 0;
    for (const row of rows) {
      const text = JSON.stringify(syncFrame(row));
      for (const ws of this.ctx.getWebSockets()) {
        let who = null;
        try { who = ws.deserializeAttachment(); } catch {}
        if (!scopeMatches(row, who)) continue;
        try { ws.send(text); sent++; } catch { /* dead socket */ }
      }
    }
    return sent;
  }

  // R2 offload (optional binding PHOTOS): DB row stays source of
  // truth; object key item-photos/{id}/v{pv} mirrors Stage6Upload.r2Key.
  async offloadPhoto(pathname, bodyText, outBody) {
    const m = pathname.match(/^\/v1\/(?:partner|admin)\/items\/(\d+)\/photo$/);
    if (!m || !this.env?.PHOTOS) return false;
    try {
      const req = JSON.parse(bodyText || '{}');
      const img = String(req.image ?? req.img ?? req.data ?? '');
      const comma = img.indexOf(',');
      if (comma < 0) return false;
      const mime = img.slice(5, img.indexOf(';')) || 'image/png';
      const bin = Uint8Array.from(atob(img.slice(comma + 1)),
        (c) => c.charCodeAt(0));
      let pv = 1;
      try { pv = JSON.parse(outBody).pv ?? 1; } catch {}
      await this.env.PHOTOS.put(`item-photos/${m[1]}/v${pv}`, bin,
        { httpMetadata: { contentType: mime } });
      return true;
    } catch { return false; }
  }

  // GET /v1/app/latest?app= (public): GitHub Releases source
  // (github_releases.mjs), Python app_latest shape/errors. Dart
  // Stage6Sync.appLatest stays the injected-callback unit; wiring
  // here because the fetch is async and env-token aware.
  async appLatest(url, request) {
    const app = String(url.searchParams.get('app') ?? '').trim().toLowerCase();
    const err = (status, code, message) => Response.json(
      { error: { code, message } }, { status });
    if (!app) return err(400, 'VALIDATION', 'لازم تحدد التطبيق');
    if (!RELEASE_APPS.includes(app)) {
      return err(404, 'NOT_FOUND', 'التطبيق مش معروف');
    }
    const apps = await this._releases.all();
    // apps/storage published list reads settings app_release_<app>.
    try {
      for (const [name, rel] of Object.entries(apps)) {
        this.sql.exec(
          "INSERT INTO settings(k,v) VALUES(?,?) ON CONFLICT(k) " +
          'DO UPDATE SET v=excluded.v',
          'app_release_' + name,
          String(rel.version_name || rel.version_code));
      }
    } catch { /* storage list is cosmetic; latest still serves */ }
    const rel = apps[app];
    if (!rel) return err(404, 'NO_RELEASE', 'مفيش نسخة منشورة للتطبيق ده');
    const body = JSON.stringify({ latest: rel });
    const etag = etagFor(body);
    if (request.headers.get('if-none-match') === etag) {
      return new Response(null, { status: 304, headers: { etag } });
    }
    return new Response(body, { status: 200, headers: {
      'content-type': 'application/json', etag,
      'cache-control': 'public, max-age=60' } });
  }

  async fetch(request) {
    const started = Date.now();
    const url = new URL(request.url);
    // Internal/debug routes are removed, not rotated: __sql, __dump,
    // __import, __tables (and any other /__* except the cron warmer)
    // answer 404 before boot, whatever an older deploy exposed.
    // Data import stays the internal importData() method, no HTTP.
    if (url.pathname.startsWith('/__') && url.pathname !== '/__warm') {
      return Response.json(
        { error: { code: 'NOT_FOUND', message: 'المسار مش موجود' } },
        { status: 404 });
    }
    if (!this.booted) this.boot();
    if (url.pathname === WS_PATH || url.pathname === STREAM_PATH) return this.stream(request, url);
    const dl = url.pathname.match(/^\/dl\/(ad|section)-(\d+)$/);
    if (request.method === 'GET' && dl) {
      const row = dl[1] === 'ad'
        ? this.sql.exec('SELECT data AS v FROM ads WHERE id=?', +dl[2]).toArray()[0]
        : this.sql.exec('SELECT image AS v FROM sections WHERE id=?', +dl[2]).toArray()[0];
      const v = String(row?.v ?? '');
      const m = v.match(/^data:([^;]+);base64,(.*)$/s);
      if (!m) return new Response('not found', { status: 404 });
      const bin = Uint8Array.from(atob(m[2]), (c) => c.charCodeAt(0));
      return new Response(bin, { headers: { 'content-type': m[1],
        'cache-control': 'public, max-age=31536000, immutable' } });
    }
    if (request.method === 'GET' && url.pathname === '/v1/app/latest') {
      return this.appLatest(url, request);
    }
    if (url.pathname === '/__warm') {
      const out = await this.call('POST', '/__warm', '', {}, '');
      return new Response(out.body, { status: out.status, headers: { 'content-type': 'application/json' } });
    }
    if (url.pathname === '/healthz') {
      const n = this.sql.exec(
        "SELECT count(*) AS n FROM sqlite_master WHERE type='table'").one().n;
      return Response.json({ ok: true, time: Math.floor(Date.now() / 1000), tables: n });
    }
    const body = request.method === 'GET' || request.method === 'HEAD'
      ? '' : await request.text();
    const headers = {};
    for (const [k, v] of request.headers) headers[k] = v;
    const seqBefore = this.maxSyncSeq();
    const notifBefore = this.maxNotifId();
    const dartStart = performance.now();
    const out = await this.call(request.method, url.pathname, url.search, headers, body);
    const dartMs = performance.now() - dartStart;
    if (out.status >= 200 && out.status < 300) {
      await this.flushPushSince(notifBefore);
      this.broadcastSyncSince(seqBefore);
      if (isOrderMutation(request.method, url.pathname)) {
        this.broadcast(orderFrame(request.method, url.pathname, out.body));
      }
      if (request.method === 'POST') {
        await this.offloadPhoto(url.pathname, body, out.body);
      }
    }
    const respHeaders = new Headers();
    for (const [k, v] of Object.entries(out.headers ?? {})) {
      if (k === 'content-length' || k === 'content-encoding') continue;
      respHeaders.set(k, v);
    }
    for (const [k, v] of Object.entries(
      cacheHeadersFor(request.method, url.pathname, url.search, out.status, out.body)))
      respHeaders.set(k, v);
    respHeaders.set('x-dart-ms', dartMs.toFixed(2));
    respHeaders.set('x-host-ms', String(Date.now() - started));
    return new Response(out.body, { status: out.status, headers: respHeaders });
  }

  async webSocketMessage(ws, message) {
    let frame = null;
    try { frame = JSON.parse(typeof message === 'string' ? message : new TextDecoder().decode(message)); } catch {}
    if (frame?.type === 'ping') ws.send(JSON.stringify({ type: 'pong', at: new Date().toISOString() }));
  }
  async webSocketClose(ws, code, reason) { try { ws.close(code, reason); } catch {} }
  async webSocketError(ws) { try { ws.close(1011, 'error'); } catch {} }
}
