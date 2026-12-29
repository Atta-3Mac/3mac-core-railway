// Atta: one 3Mac copy on Vercel — real platform entry (2026-12-29).
// Vercel functions have no durable disk: /tmp is writable but wiped on
// cold start, so this copy (1) keeps its SQLite DB + dashboard state
// in /tmp, (2) pulls every replication event it missed from the
// active writer (or best peer) before answering its first request,
// and (3) never serves replica GET reads from a possibly-stale local
// DB (replicaReads:false — reads proxy to the writer until failover
// makes this copy the writer, by then catch-up has run).
// Secrets only from env at the entry, never in code.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { makeNodeCopy } from './node_copy.mjs';

export function makeVercelCopy(opts = {}) {
  const statePath = opts.statePath ?? '/tmp/mac3-dashboard.json';
  let data = {};
  try { data = JSON.parse(readFileSync(statePath, 'utf8')); } catch { /* cold */ }
  let saveTimer = null;
  const flushState = () => {
    try {
      mkdirSync(dirname(statePath), { recursive: true });
      writeFileSync(statePath, JSON.stringify(data));
    } catch { /* ephemeral disk: dashboard sync from peers restores */ }
  };
  const dashboardStore = {
    get: (k) => data[k],
    set: (k, v) => {
      data[k] = v;
      if (!saveTimer) {
        saveTimer = setTimeout(() => { saveTimer = null; flushState(); }, 50);
        saveTimer.unref?.();
      }
    },
  };
  const copy = makeNodeCopy({ selfId: 'vercel', ...opts,
    dbPath: opts.dbPath ?? '/tmp/mac3.db',
    dashboardStore, replicaReads: false });

  let bootCatchUp = null;
  function ensureCaughtUp(fetchFn = fetch) {
    if (!bootCatchUp)
      bootCatchUp = (async () => {
        if ((copy.dashboard?.version?.().seq ?? 0) === 0)
          await copy.tick(fetchFn).catch(() => null);
        return copy.catchUp(fetchFn);
      })().catch(e => ({ ok: false, error: String(e?.message ?? e) }));
    return bootCatchUp;
  }
  async function handle(request, fetchFn = fetch) {
    await ensureCaughtUp(fetchFn);
    return copy.handle(request, fetchFn);
  }
  return { ...copy, handle, ensureCaughtUp, flushState,
    get caughtUp() { return bootCatchUp; } };
}
