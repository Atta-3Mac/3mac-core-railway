// Atta: item 34 entry templates for the ten hostings (isolated, 2026-12-30).
// Local templates only: no live URL, account, secret, or key is embedded.
// The production entry injects peers, releases, the replication secret from
// its own environment, and the platform store dependency. Nothing serves
// before ready(): the durable baseline is loaded first, then the guard is
// created, and only then may handle() answer. A request that arrives early
// fails safe with 503 (or 401 on a secret path with a wrong secret), never
// with a cold/weaker state.
import { makeNoFallsUnified } from './no_falls_core.mjs';
import { isWeakerBaseline, makeCloudflareDurableObjectStore,
  makeSupabaseStore, makeVercelStore } from './store_adapters.mjs';

const KEY = 'item34:lastGood:v1';
const SECRET_PATHS = new Set(['/v1/sync/state', '/v1/sync/push',
  '/v1/transfer-sync', '/v1/repl/events', '/v1/repl/apply']);
const clone = (x) => x == null ? x : JSON.parse(JSON.stringify(x));
const json = (body, status = 200, headers = {}) =>
  Response.json(body, { status, headers });

function secretEquals(given, expected) {
  if (!expected || given.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++)
    diff |= given.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

// Deploy order is weakest -> strongest, exactly as DEPLOY-PLAN-2026-12-30.md.
// durableClaim is what may be claimed before live proof: Node file stores and
// Vercel adopt-every-wake must still prove persistence live; the template
// never upgrades a claim by itself.
export const ENTRY_TEMPLATES = Object.freeze([
  { order: 1, id: 'snapdeploy', name: 'SnapDeploy', runtime: 'node',
    storeKind: 'node-file', durableClaim: 'prove-file-persistence-live',
    requires: ['baselinePath', 'makeFileStore'] },
  { order: 2, id: 'reverhost', name: 'Reverhost', runtime: 'node',
    storeKind: 'node-file', durableClaim: 'prove-file-persistence-live',
    requires: ['baselinePath', 'makeFileStore'] },
  { order: 3, id: 'bonto', name: 'Bonto', runtime: 'node',
    storeKind: 'node-file', durableClaim: 'prove-file-persistence-live',
    requires: ['baselinePath', 'makeFileStore'] },
  { order: 4, id: 'dockhosting', name: 'DockHosting', runtime: 'node',
    storeKind: 'node-file', durableClaim: 'prove-file-persistence-live',
    requires: ['baselinePath', 'makeFileStore'] },
  { order: 5, id: 'vercel', name: 'Vercel', runtime: 'edge',
    storeKind: 'vercel-external-or-adopt-every-wake',
    durableClaim: 'external-store-only-otherwise-adopt-every-wake',
    requires: [] },
  { order: 6, id: 'supabase', name: 'Supabase', runtime: 'edge',
    storeKind: 'supabase-table', durableClaim: 'prove-table-live',
    requires: ['supabasePort'] },
  { order: 7, id: 'railway', name: 'Railway', runtime: 'node',
    storeKind: 'node-file', durableClaim: 'prove-file-persistence-live',
    requires: ['baselinePath', 'makeFileStore'] },
  { order: 8, id: 'cloudflare3', name: 'Cloudflare3', runtime: 'worker',
    storeKind: 'cloudflare-durable-object',
    durableClaim: 'prove-do-binding-live',
    requires: ['durableObjectStorage'] },
  { order: 9, id: 'cloudflare2', name: 'Cloudflare2', runtime: 'worker',
    storeKind: 'cloudflare-durable-object',
    durableClaim: 'prove-do-binding-live',
    requires: ['durableObjectStorage'] },
  { order: 10, id: 'cloudflare', name: 'Cloudflare الأساسية',
    runtime: 'worker', storeKind: 'cloudflare-durable-object',
    durableClaim: 'prove-do-binding-live-last-no-storage-deletion',
    requires: ['durableObjectStorage'] },
].map((t) => Object.freeze({ ...t, requires: Object.freeze([...t.requires]) })));

function requireDeps(template, deps) {
  if (!deps || typeof deps !== 'object')
    throw new Error(`${template.id} entry dependencies are required`);
  // Peers and releases are injected explicitly so a template can never
  // silently fall back to a live address or a live release source.
  if (!Array.isArray(deps.peers))
    throw new Error(`${template.id} entry requires injected peers array`);
  if (!deps.releases || typeof deps.releases.latest !== 'function')
    throw new Error(`${template.id} entry requires injected releases.latest`);
  if (!('replSecret' in deps))
    throw new Error(`${template.id} entry requires replSecret injected `
      + 'from the hosting environment (null is allowed, never hardcoded)');
  for (const name of template.requires)
    if (deps[name] == null)
      throw new Error(`${template.id} entry requires ${name}`);
}

function createStore(template, deps) {
  switch (template.storeKind) {
    case 'node-file': {
      if (typeof deps.makeFileStore !== 'function')
        throw new Error(`${template.id} entry requires makeFileStore function`);
      // The Node entry imports makeFileStore from file_store.mjs and passes
      // it in, so edge/worker bundles never pull node:fs through this file.
      return deps.makeFileStore(deps.baselinePath);
    }
    case 'vercel-external-or-adopt-every-wake':
      return makeVercelStore({ external: deps.externalStore ?? null });
    case 'supabase-table':
      return makeSupabaseStore(deps.supabasePort);
    case 'cloudflare-durable-object':
      return makeCloudflareDurableObjectStore(deps.durableObjectStorage);
    default:
      throw new Error(`unknown store kind ${template.storeKind}`);
  }
}

// One monotonic gate in front of every store kind, including the raw Node
// file store: seq never regresses, same-seq hash never changes, and no app
// latest ever goes below the saved number.
function monotonicStore(inner) {
  let loaded = false;
  return {
    mode: inner.mode ?? 'node-file',
    get durable() { return inner.durable ?? null; },
    get requiresAdoptEveryWake() {
      return inner.requiresAdoptEveryWake ?? false;
    },
    stats: () => inner.stats?.() ?? { mode: inner.mode ?? 'node-file',
      durable: inner.durable ?? null, loaded },
    async ready() {
      const value = inner.ready ? await inner.ready() : inner.get(KEY);
      loaded = true;
      return clone(value);
    },
    get(key = KEY) {
      if (!loaded)
        throw new Error('entry store used before await ready(): '
          + 'refusing cold guess');
      return clone(inner.get(key));
    },
    set(key, value) {
      if (!loaded)
        throw new Error('entry store used before await ready(): '
          + 'refusing cold guess');
      const current = inner.get(key);
      if (isWeakerBaseline(value, current)) return false;
      const accepted = inner.set(key, clone(value));
      return accepted !== false;
    },
    async flush() {
      if (inner.flush) return inner.flush();
      return this.stats();
    },
  };
}

export function createEntryTemplate(id, deps = {}) {
  const template = ENTRY_TEMPLATES.find((t) => t.id === id);
  if (!template) throw new Error(`unknown entry template: ${id}`);
  requireDeps(template, deps);

  const store = monotonicStore(createStore(template, deps));
  let state = 'not-ready'; // not-ready | readying | ready | failed
  let readyPromise = null;
  let guard = null;
  let lastError = null;
  let earlyRefused = 0;

  async function ready() {
    if (state === 'ready') return stats();
    readyPromise ??= (async () => {
      state = 'readying';
      try {
        await store.ready();
        // Guard is created only after the baseline load completes.
        guard = makeNoFallsUnified({
          selfId: template.id,
          replSecret: deps.replSecret ?? null,
          peers: deps.peers,
          releases: deps.releases,
          dashboardStore: deps.dashboardStore,
          appHandler: deps.appHandler,
          repl: deps.repl ?? null,
          dashboardToken: deps.dashboardToken ?? null,
          replicaReads: deps.replicaReads,
          onBecomeActive: deps.onBecomeActive,
          fetchFn: deps.fetchFn,
          env: deps.env ?? {},
          retryAttempts: deps.retryAttempts,
          retryDelayMs: deps.retryDelayMs,
          nowFn: deps.nowFn,
          lastGoodStore: store,
        });
        state = 'ready';
        lastError = null;
        return stats();
      } catch (e) {
        state = 'failed';
        lastError = e;
        guard = null;
        throw e;
      } finally {
        readyPromise = null;
      }
    })();
    return readyPromise;
  }

  function stats() {
    return {
      order: template.order, id: template.id, storeKind: template.storeKind,
      durableClaim: template.durableClaim, state,
      guardCreated: guard !== null, earlyRefused,
      store: store.stats(),
      guard: guard ? guard.stats() : null,
      lastError: lastError ? String(lastError.message ?? lastError) : null,
    };
  }

  // Seed/advance the baseline after ready() and before opening traffic.
  // Weaker values are refused by the monotonic gate; flush proves the
  // durable write where the platform store supports it.
  async function seedBaseline(value) {
    if (state !== 'ready')
      throw new Error(`${template.id} seedBaseline requires await ready() first`);
    const accepted = store.set(KEY, clone(value));
    if (accepted) await store.flush();
    return accepted;
  }

  async function handle(request, fetchFn = deps.fetchFn ?? fetch) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';
    if (state !== 'ready' || !guard) {
      earlyRefused++;
      // Protection boundary first, even while warming: a wrong secret is
      // 401, a missing secret configuration is 503, never an open door.
      if (SECRET_PATHS.has(path)) {
        if (!deps.replSecret)
          return json({ ok: false, error: 'internal_secret_not_configured',
            stateSource: 'unverified',
            messageAr: 'مزامنة النسخ مقفولة: مفيش سر نسخ مضبوط' }, 503,
            { 'x-3mac-state-source': 'unverified' });
        if (!secretEquals(request.headers.get('x-3mac-repl') ?? '',
            deps.replSecret))
          return json({ ok: false, error: 'unauthorized',
            stateSource: 'unverified',
            messageAr: 'مش مصرح: سر مزامنة النسخ ناقص أو غلط' }, 401,
            { 'x-3mac-state-source': 'unverified' });
      }
      return json({ ok: false, error: 'warming', stateSource: 'unverified',
        self: template.id,
        messageAr: 'النسخة لسه بتصحى وبتحمل آخر حالة سليمة، بدّل لاستضافة تانية' },
        503, { 'x-3mac-state-source': 'unverified' });
    }
    return guard.handle(request, fetchFn);
  }

  return { template, ready, handle, seedBaseline,
    flush: () => store.flush(), stats,
    lastGood: () => state === 'ready' ? store.get(KEY) : null };
}

// Named factories, in deploy order weakest -> strongest.
export const createSnapDeployEntry = (deps) =>
  createEntryTemplate('snapdeploy', deps);
export const createReverhostEntry = (deps) =>
  createEntryTemplate('reverhost', deps);
export const createBontoEntry = (deps) =>
  createEntryTemplate('bonto', deps);
export const createDockHostingEntry = (deps) =>
  createEntryTemplate('dockhosting', deps);
export const createVercelEntry = (deps) =>
  createEntryTemplate('vercel', deps);
export const createSupabaseEntry = (deps) =>
  createEntryTemplate('supabase', deps);
export const createRailwayEntry = (deps) =>
  createEntryTemplate('railway', deps);
export const createCloudflare3Entry = (deps) =>
  createEntryTemplate('cloudflare3', deps);
export const createCloudflare2Entry = (deps) =>
  createEntryTemplate('cloudflare2', deps);
export const createCloudflareEntry = (deps) =>
  createEntryTemplate('cloudflare', deps);
