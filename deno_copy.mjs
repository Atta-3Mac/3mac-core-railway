// Atta: one 3Mac copy on Supabase Edge Functions — real Deno entry
// (2026-12-29). Web APIs only in this file: no static node:* import,
// so the function can never die at boot because of the app DB.
// Secrets from Deno.env (MAC3_REPL_SECRET / DASHBOARD_TOKEN), never
// in code. The /functions/v1/core gateway prefix is stripped here.
//
// Full mode: wasm_copy.mjs loads (sql.js WASM SQLite) -> this
// copy carries the app DB in ephemeral /tmp, catches up from the
// writer before its first reply, and never serves stale replica
// reads. Degraded mode: wasm_copy cannot load on this runtime ->
// dashboard + forced-update latest + /dl still served locally, app
// API proxied to the active writer, replication apply refused 501.
// Degraded is named in the x-3mac-copy-mode header, never hidden.
import { makeUnified } from './unified_core.mjs';

export async function makeDenoCopy(opts = {}) {
  const env = opts.env
    ?? (globalThis.Deno?.env?.toObject?.() ?? {});
  const selfId = opts.selfId ?? 'supabase';
  const replSecret = opts.replSecret ?? env.MAC3_REPL_SECRET ?? null;
  const dashboardToken = opts.dashboardToken
    ?? env.DASHBOARD_TOKEN ?? null;
  let copy = null, mode = 'degraded', loadError = null;
  try {
    const loader = opts.loadNodeCopy
      ?? (() => import('./wasm_copy.mjs'));
    const mod = await loader();
    copy = await mod.makeWasmCopy({ selfId, replSecret, dashboardToken,
      dbPath: opts.dbPath ?? '/tmp/mac3.db', replicaReads: false,
      fetchFn: opts.fetchFn, retryDelayMs: opts.retryDelayMs });
    mode = 'full';
  } catch (e) {
    loadError = String(e?.message ?? e).slice(0, 200);
    copy = makeUnified({ selfId, replSecret, dashboardToken, env,
      fetchFn: opts.fetchFn, retryDelayMs: opts.retryDelayMs });
  }
  let bootCatchUp = null;
  function ensureCaughtUp(fetchFn = fetch) {
    if (mode === 'full' && !bootCatchUp)
      bootCatchUp = (async () => {
        // Ephemeral isolate: dashboard state starts seq=0 every cold
        // start, so adopt the group's state before first reply.
        if ((copy.dashboard?.version?.().seq ?? 0) === 0)
          await copy.tick(fetchFn).catch(() => null);
        return copy.catchUp(fetchFn);
      })().catch(e => ({ ok: false, error: String(e?.message ?? e) }));
    return bootCatchUp ?? Promise.resolve(
      { ok: false, error: 'degraded: no replica store' });
  }
  async function handle(request, fetchFn = fetch) {
    const url = new URL(request.url);
    let req = request;
    for (const prefix of ['/functions/v1/core', '/core']) {
      if (url.pathname === prefix || url.pathname.startsWith(prefix + '/')) {
        url.pathname = url.pathname.slice(prefix.length) || '/';
        req = new Request(url.toString(), request);
        break;
      }
    }
    await ensureCaughtUp(fetchFn);
    const res = await copy.handle(req, fetchFn);
    const headers = new Headers(res.headers);
    headers.set('x-3mac-copy-mode', mode);
    return new Response(res.body, { status: res.status, headers });
  }
  return { handle, ensureCaughtUp, mode, loadError, copy };
}
