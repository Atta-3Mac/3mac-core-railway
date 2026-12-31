// Atta: item 34 local deploy bundle 5/10 — Vercel.
// Packaging only, not deployed. No secret, key, account, or new live
// link is embedded: the production entry injects peers,
// releases.latest, replSecret from the hosting environment (null
// allowed, never hardcoded), and the platform store dependency.
// await entry.ready() must complete before traffic opens; seed the
// baseline from the verified group state before opening replies.
import { createVercelEntry } from './entry_templates.mjs';

export const BUNDLE = Object.freeze({
  order: 5, id: 'vercel', name: 'Vercel',
  runtime: 'edge', storeKind: 'vercel-external-or-adopt-every-wake',
  durableClaim: 'external-store-only-otherwise-adopt-every-wake',
  requires: Object.freeze([]),
});

export function createEntry(deps = {}) {
  return createVercelEntry(deps);
}

export default createEntry;
