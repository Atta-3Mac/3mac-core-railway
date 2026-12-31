// Atta: item 34 ACTIVATED entry layer (local bundle, not deployed).
// Builds the no-falls guard around the REAL platform copy: same
// dashboard store (one state, never a divergent second copy), app
// requests delegated to the platform copy handler, replication object
// passed through. Peers come from the preserved HOSTINGS registry,
// releases from the preserved GithubReleases, replSecret and store
// configuration from the hosting environment/platform only. No secret,
// key, account, or new live link is embedded. Nothing serves before
// ready(): early requests fail safe 503 (wrong secret 401, missing
// secret configuration 503), never a cold/weaker state.
import { createEntry, BUNDLE } from './entry.mjs';
import { HOSTINGS } from '../dashboard_core.js';
import { GithubReleases } from '../github_releases.mjs';
import { isWeakerBaseline } from './store_adapters.mjs';

const SECRET_PATHS = new Set(['/v1/sync/state', '/v1/sync/push',
  '/v1/transfer-sync', '/v1/repl/events', '/v1/repl/apply']);
const json = (body, status = 200, headers = {}) =>
  Response.json(body, { status, headers });

function secretEquals(given, expected) {
  if (!expected || given.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++)
    diff |= given.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

// Supabase durable baseline port from environment only (PostgREST,
// service-role key from env, never in code). The table and its RLS are
// item34/schema.sql; conditional advance is checked here against the
// current row and must also be enforced in SQL/RPC before live use
// (see schema.sql note) so two racing writers cannot regress it.
export function makeSupabaseEnvPort(env = {}, fetchFn = fetch) {
  const base = String(env.SUPABASE_URL ?? '').replace(/\/+$/, '');
  const key = env.SUPABASE_SERVICE_ROLE_KEY ?? '';
  if (!base || !key)
    throw new Error('supabase item34 store requires SUPABASE_URL and '
      + 'SUPABASE_SERVICE_ROLE_KEY in the hosting environment; '
      + 'refusing to serve without a durable baseline store');
  const headers = { apikey: key, authorization: `Bearer ${key}`,
    'content-type': 'application/json' };
  const table = `${base}/rest/v1/item34_last_good`;
  async function selectOne(rowKey) {
    const r = await fetchFn(
      `${table}?key=eq.${encodeURIComponent(rowKey)}&select=*`,
      { headers });
    if (!r.ok) throw new Error(`supabase baseline select ${r.status}`);
    const rows = await r.json();
    return Array.isArray(rows) && rows.length ? rows[0] : null;
  }
  async function upsertIfNewer(row) {
    const current = await selectOne(row.key);
    if (current && isWeakerBaseline(row.payload, current.payload))
      return false;
    const r = await fetchFn(table, { method: 'POST',
      headers: { ...headers,
        prefer: 'resolution=merge-duplicates,return=minimal' },
      body: JSON.stringify(row) });
    if (!r.ok) throw new Error(`supabase baseline upsert ${r.status}`);
    return true;
  }
  return { selectOne, upsertIfNewer };
}

export function createActivated(deps = {}) {
  const selfId = deps.selfId ?? BUNDLE.id;
  if (selfId !== BUNDLE.id)
    throw new Error(`activated bundle is ${BUNDLE.id}, not ${selfId}`);
  const env = deps.env ?? {};
  const copy = deps.copy ?? null;
  const replSecret = 'replSecret' in deps
    ? deps.replSecret : (env.MAC3_REPL_SECRET ?? null);
  const peers = deps.peers
    ?? HOSTINGS.filter((h) => h.id !== selfId);
  const releases = deps.releases
    ?? new GithubReleases({ env, fetchFn: deps.fetchFn });
  const stripPrefixes = deps.stripPrefixes ?? [];

  let state = 'not-ready'; // not-ready | readying | ready | failed
  let readyPromise = null;
  let guardEntry = null;
  let lastError = null;
  let earlyRefused = 0;

  const dashboardStore = () => deps.dashboardStore
    ?? copy?.dashboard?.store
    ?? copy?.unified?.dashboard?.store
    ?? copy?.copy?.dashboard?.store
    ?? null;
  const appHandler = deps.appHandler ?? (async (request) => {
    if (!copy?.handle)
      throw new Error('activated entry requires the platform copy handler');
    return copy.handle(request, deps.fetchFn);
  });

  function storeDeps() {
    switch (BUNDLE.storeKind) {
      case 'node-file':
        return { baselinePath: deps.baselinePath
          ?? env.ITEM34_BASELINE_FILE ?? './item34-last-good.json' };
      case 'vercel-external-or-adopt-every-wake':
        // No durable disk and no injected external store: explicit
        // adopt-every-wake, durable=false, never a saved claim.
        return { externalStore: deps.externalStore ?? null };
      case 'supabase-table':
        return { supabasePort: deps.supabasePort
          ?? makeSupabaseEnvPort(env, deps.fetchFn ?? fetch) };
      case 'cloudflare-durable-object': {
        const storage = deps.durableObjectStorage ?? deps.ctx?.storage;
        if (!storage)
          throw new Error('cloudflare item34 store requires the '
            + 'Durable Object storage from the platform entry');
        return { durableObjectStorage: storage };
      }
      default:
        throw new Error(`unknown store kind ${BUNDLE.storeKind}`);
    }
  }

  async function ready() {
    if (state === 'ready') return stats();
    readyPromise ??= (async () => {
      state = 'readying';
      try {
        // Platform copy first (Cloudflare DO loads its dashboard state
        // inside blockConcurrencyWhile), then the guard baseline load,
        // and only then may any request be answered.
        if (copy?.ready) await copy.ready;
        const store = dashboardStore();
        if (!store)
          throw new Error('activated entry cannot resolve the platform '
            + 'dashboard store; refusing a divergent second state');
        guardEntry = createEntry({
          peers, releases, replSecret, env,
          dashboardStore: store, appHandler,
          repl: deps.repl ?? copy?.repl ?? copy?.copy?.repl ?? null,
          dashboardToken: deps.dashboardToken
            ?? env.DASHBOARD_TOKEN ?? null,
          replicaReads: deps.replicaReads
            ?? !(selfId === 'vercel' || selfId === 'supabase'),
          onBecomeActive: deps.onBecomeActive
            ?? (() => { copy?.reboot?.() ?? copy?.copy?.reboot?.(); }),
          fetchFn: deps.fetchFn,
          retryAttempts: deps.retryAttempts,
          retryDelayMs: deps.retryDelayMs,
          nowFn: deps.nowFn,
          ...storeDeps(),
        });
        await guardEntry.ready();
        state = 'ready';
        lastError = null;
        return stats();
      } catch (e) {
        state = 'failed';
        lastError = e;
        guardEntry = null;
        throw e;
      } finally {
        readyPromise = null;
      }
    })();
    return readyPromise;
  }

  function stats() {
    return { selfId, order: BUNDLE.order, storeKind: BUNDLE.storeKind,
      durableClaim: BUNDLE.durableClaim, state, earlyRefused,
      guard: guardEntry ? guardEntry.stats() : null,
      lastError: lastError
        ? String(lastError.message ?? lastError) : null };
  }

  function schedulePlatformFlush(ctx) {
    // Guard dashboard writes share the platform store; persist them the
    // platform way (DO defer-flush / Vercel state file) without gating
    // the reply on storage.
    const flush = () => {
      try { copy?.flush?.()?.catch?.(() => {}); } catch { /* contained */ }
      try { copy?.flushState?.(); } catch { /* contained */ }
    };
    if (ctx?.waitUntil) {
      try { ctx.waitUntil(Promise.resolve().then(flush)); return; }
      catch { /* fall through */ }
    }
    const t = setTimeout(flush, 0);
    t?.unref?.();
  }

  async function handle(request, fetchFn, ctx) {
    let req = request;
    const url = new URL(request.url);
    for (const prefix of stripPrefixes) {
      if (url.pathname === prefix
          || url.pathname.startsWith(prefix + '/')) {
        url.pathname = url.pathname.slice(prefix.length) || '/';
        req = new Request(url.toString(), request);
        break;
      }
    }
    const path = url.pathname.replace(/\/+$/, '') || '/';
    if (state !== 'ready' || !guardEntry) {
      earlyRefused++;
      ready().catch(() => {}); // wake continues; this request fails safe
      if (SECRET_PATHS.has(path)) {
        if (!replSecret)
          return json({ ok: false,
            error: 'internal_secret_not_configured',
            stateSource: 'unverified',
            messageAr: 'مزامنة النسخ مقفولة: مفيش سر نسخ مضبوط' }, 503,
            { 'x-3mac-state-source': 'unverified' });
        if (!secretEquals(req.headers.get('x-3mac-repl') ?? '',
            replSecret))
          return json({ ok: false, error: 'unauthorized',
            stateSource: 'unverified',
            messageAr: 'مش مصرح: سر مزامنة النسخ ناقص أو غلط' }, 401,
            { 'x-3mac-state-source': 'unverified' });
      }
      return json({ ok: false, error: 'warming',
        stateSource: 'unverified', self: selfId,
        messageAr: 'النسخة لسه بتصحى وبتحمل آخر حالة سليمة، بدّل لاستضافة تانية' },
        503, { 'x-3mac-state-source': 'unverified' });
    }
    const res = await guardEntry.handle(req, fetchFn ?? deps.fetchFn);
    schedulePlatformFlush(ctx);
    return res;
  }

  return { handle, ready, stats, copy,
    seedBaseline: (value) => {
      if (state !== 'ready' || !guardEntry)
        throw new Error('seedBaseline requires await ready() first');
      return guardEntry.seedBaseline(value);
    },
    flush: async () => {
      if (guardEntry) await guardEntry.flush();
      if (copy?.flush) await copy.flush();
      copy?.flushState?.();
      return stats();
    },
    get guardEntry() { return guardEntry; } };
}

export default createActivated;
