// Atta: item 34 ACTIVATED platform entry — supabase (local bundle, NOT deployed).
// Explicit named change from the preserved full bundle: core.ts now
// routes every request through the item34 no-falls guard after ready().
// Peers (preserved HOSTINGS registry), releases (preserved
// GithubReleases), replSecret (hosting environment only), and the
// durable baseline store (platform) are injected in
// item34/activated.mjs. No secret, key, account, or new live link is
// embedded. All other runtime files are preserved byte-for-byte.
import { makeDenoCopy } from './deno_copy.mjs';
import { createActivated } from './item34/activated.mjs';
const copy = await makeDenoCopy({ selfId:'supabase' });
const activated = createActivated({ copy, env: Deno.env.toObject(),
  selfId: 'supabase',
  stripPrefixes: ['/functions/v1/core', '/core'] });
activated.ready().catch(() => {});
Deno.serve((req) => activated.handle(req));
