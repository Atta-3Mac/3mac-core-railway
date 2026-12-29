// Atta unified entry vercel: secret only from env MAC3_REPL_SECRET, never in code.
// Vercel: /tmp DB + dashboard state, catch-up before first reply,
// no stale replica reads. Secrets from env only.
import { makeVercelCopy } from '../vercel_copy.mjs';
export const copy = makeVercelCopy({ selfId:'vercel',
  replSecret: process.env.MAC3_REPL_SECRET ?? null,
  dashboardToken: process.env.DASHBOARD_TOKEN ?? null });
export default { fetch: (req) => copy.handle(req) };
