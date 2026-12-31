// Atta: item 34 ACTIVATED platform entry — vercel (local bundle, NOT deployed).
// Explicit named change from the preserved full bundle: api/core.mjs now
// routes every request through the item34 no-falls guard after ready().
// Peers (preserved HOSTINGS registry), releases (preserved
// GithubReleases), replSecret (hosting environment only), and the
// durable baseline store (platform) are injected in
// item34/activated.mjs. No secret, key, account, or new live link is
// embedded. All other runtime files are preserved byte-for-byte.
import { makeVercelCopy } from '../vercel_copy.mjs';
import { createActivated } from '../item34/activated.mjs';
export const copy = makeVercelCopy({ selfId:'vercel',
  replSecret: process.env.MAC3_REPL_SECRET ?? null,
  dashboardToken: process.env.DASHBOARD_TOKEN ?? null });
export const activated = createActivated({ copy, env: process.env, selfId: 'vercel' });
activated.ready().catch(() => {});
export default { fetch: (req) => activated.handle(req) };
