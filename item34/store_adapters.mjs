// Atta: durable last-good store adapters for item 34 (isolated, 2026-12-30).
// The guard interface is synchronous {get,set}. Async durable stores are
// therefore preloaded once at wake (await adapter.ready() BEFORE creating
// the guard / serving), served from cache, and written through a serial
// queue. Call await adapter.flush() before claiming durability.
// Monotonic rule everywhere: seq never regresses, same-seq hash never
// changes, and no app latest ever goes below the saved number.

const clone = (x) => x == null ? x : JSON.parse(JSON.stringify(x));

export function isWeakerBaseline(next, current) {
  if (!current) return false;
  if (!next || !Number.isInteger(next.seq) || next.seq <= 0) return true;
  if (next.seq < current.seq) return true;
  if (next.seq === current.seq && next.hash !== current.hash) return true;
  for (const [app, rel] of Object.entries(current.latest ?? {})) {
    const n = next.latest?.[app];
    if (rel && (!n || Number(n.version_code) < Number(rel.version_code)))
      return true;
  }
  return false;
}

function makeAsyncCachedStore({ mode, durable, load, persist }) {
  let cache = undefined;
  let loaded = false;
  let readyPromise = null;
  let queue = Promise.resolve();
  let lastError = null;
  let writes = 0, rejectedWeaker = 0, failedWrites = 0;
  const stats = () => ({ mode, durable, loaded, writes, rejectedWeaker,
    failedWrites, lastError: lastError ? String(lastError.message ?? lastError) : null });
  return {
    mode, durable, stats,
    get lastError() { return lastError; },
    async ready() {
      if (loaded) return clone(cache);
      // Concurrent wake shares one load; two racing loads could otherwise
      // let an older snapshot overwrite a newer baseline in cache.
      readyPromise ??= (async () => {
        cache = clone(await load());
        loaded = true;
        return clone(cache);
      })();
      const pending = readyPromise;
      try { return await pending; }
      finally { if (readyPromise === pending) readyPromise = null; }
    },
    get() {
      if (!loaded) throw new Error(
        `${mode} store used before await ready(): refusing cold guess`);
      return clone(cache);
    },
    set(_key, value) {
      if (!loaded) throw new Error(
        `${mode} store used before await ready(): refusing cold guess`);
      if (isWeakerBaseline(value, cache)) { rejectedWeaker++; return false; }
      cache = clone(value);
      const snapshot = clone(value);
      queue = queue.then(async () => {
        try { await persist(snapshot); writes++; lastError = null; }
        catch (e) { failedWrites++; lastError = e; }
      });
      return true;
    },
    async flush() {
      await queue;
      if (lastError) {
        // One explicit retry of the newest cache on flush.
        try { await persist(clone(cache)); writes++; lastError = null; }
        catch (e) { failedWrites++; lastError = e; throw e; }
      }
      return stats();
    },
  };
}

// 1) Cloudflare Durable Object storage (async get/put, optional transaction).
export function makeCloudflareDurableObjectStore(storage,
    { key = 'item34:lastGood:v1' } = {}) {
  if (!storage || typeof storage.get !== 'function'
      || typeof storage.put !== 'function')
    throw new Error('Cloudflare DO storage with async get/put is required');
  return makeAsyncCachedStore({
    mode: 'cloudflare-durable-object', durable: true,
    load: () => storage.get(key),
    persist: async (value) => {
      if (typeof storage.transaction === 'function') {
        await storage.transaction(async (txn) => {
          const current = await txn.get(key);
          if (!isWeakerBaseline(value, current)) await txn.put(key, value);
        });
      } else {
        const current = await storage.get(key);
        if (!isWeakerBaseline(value, current)) await storage.put(key, value);
      }
    },
  });
}

// 2) Vercel: no durable disk. Either an explicitly durable external store,
// or adopt-every-wake ephemeral mode that must never claim saved protection.
export function makeVercelStore({ external = null } = {}) {
  if (!external) {
    const mem = new Map();
    const store = makeAsyncCachedStore({
      mode: 'vercel-adopt-every-wake', durable: false,
      load: async () => mem.get('v'),
      persist: async (v) => { mem.set('v', clone(v)); },
    });
    store.requiresAdoptEveryWake = true;
    return store;
  }
  if (typeof external.get !== 'function' || typeof external.set !== 'function')
    throw new Error('Vercel external store needs async get/set');
  if (external.durable !== true)
    throw new Error('Vercel external store must declare durable:true; '
      + 'otherwise use adopt-every-wake and claim no saved protection');
  const store = makeAsyncCachedStore({
    mode: 'vercel-external-durable', durable: true,
    load: () => external.get('item34:lastGood:v1'),
    persist: async (value) => {
      const current = await external.get('item34:lastGood:v1');
      if (!isWeakerBaseline(value, current))
        await external.set('item34:lastGood:v1', value);
    },
  });
  store.requiresAdoptEveryWake = false;
  return store;
}

// 3) Supabase durable table through an abstract port (no SDK, no secrets):
// port.selectOne(key) -> row|null; port.upsertIfNewer(row) -> boolean.
// Row: {key, seq, hash, payload, verified_at}. The SQL below is the
// production shape: RLS on, anon/authenticated revoked, service role only.
export const SUPABASE_LAST_GOOD_SQL = `
create table if not exists public.item34_last_good (
  key text primary key,
  seq bigint not null check (seq > 0),
  hash text not null,
  payload jsonb not null,
  verified_at timestamptz not null default now()
);
alter table public.item34_last_good enable row level security;
revoke all on public.item34_last_good from anon, authenticated;
grant select, insert, update on public.item34_last_good to service_role;
-- No permissive RLS policy for anon/authenticated: default deny.
-- Conditional advance is enforced in the adapter and must also be
-- enforced by the upsert query (seq greater, or equal seq same hash,
-- and no latest regression inside payload) before production use.
`.trim();

export function makeSupabaseStore(port, { key = 'item34:lastGood:v1' } = {}) {
  if (!port || typeof port.selectOne !== 'function'
      || typeof port.upsertIfNewer !== 'function')
    throw new Error('Supabase port needs selectOne/upsertIfNewer');
  return makeAsyncCachedStore({
    mode: 'supabase-table', durable: true,
    load: async () => {
      const row = await port.selectOne(key);
      return row ? clone(row.payload) : undefined;
    },
    persist: async (value) => {
      const row = { key, seq: value.seq, hash: value.hash,
        payload: clone(value), verified_at: value.verifiedAt ?? null };
      const accepted = await port.upsertIfNewer(row);
      if (accepted === false) {
        const current = await port.selectOne(key);
        if (current && isWeakerBaseline(value, current.payload))
          return; // a stronger row already won; never regress it
        throw new Error('supabase conditional upsert refused');
      }
    },
  });
}
