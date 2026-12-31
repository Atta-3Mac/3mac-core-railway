// Atta: item 34 local deploy bundle 4/10 — DockHosting.
// Packaging only, not deployed. No secret, key, account, or new live
// link is embedded: the production entry injects peers,
// releases.latest, replSecret from the hosting environment (null
// allowed, never hardcoded), and the platform store dependency.
// await entry.ready() must complete before traffic opens; seed the
// baseline from the verified group state before opening replies.
import { createDockHostingEntry } from './entry_templates.mjs';
import { makeFileStore } from './file_store.mjs';

export const BUNDLE = Object.freeze({
  order: 4, id: 'dockhosting', name: 'DockHosting',
  runtime: 'node', storeKind: 'node-file',
  durableClaim: 'prove-file-persistence-live',
  requires: Object.freeze(["baselinePath","makeFileStore"]),
});

export function createEntry(deps = {}) {
  return createDockHostingEntry({ makeFileStore, ...deps });
}

export default createEntry;
