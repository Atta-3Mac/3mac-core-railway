// Atta: item 34 local deploy bundle 6/10 — Supabase.
// Packaging only, not deployed. No secret, key, account, or new live
// link is embedded: the production entry injects peers,
// releases.latest, replSecret from the hosting environment (null
// allowed, never hardcoded), and the platform store dependency.
// await entry.ready() must complete before traffic opens; seed the
// baseline from the verified group state before opening replies.
import { createSupabaseEntry } from './entry_templates.mjs';
export { SUPABASE_LAST_GOOD_SQL } from './store_adapters.mjs';

export const BUNDLE = Object.freeze({
  order: 6, id: 'supabase', name: 'Supabase',
  runtime: 'edge', storeKind: 'supabase-table',
  durableClaim: 'prove-table-live',
  requires: Object.freeze(["supabasePort"]),
});

export function createEntry(deps = {}) {
  return createSupabaseEntry(deps);
}

export default createEntry;
