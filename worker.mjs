// Atta unified entry cloudflare3: secret only from env MAC3_REPL_SECRET, never in code.
import { makeDoCopy } from './do_copy.mjs';
export class CoreDO {
  constructor(ctx, env) { this.copy = makeDoCopy(ctx, env, { selfId:'cloudflare3' }); }
  fetch(req) { return this.copy.handle(req); }
}
export default { fetch: (req, env) => env.CORE.get(env.CORE.idFromName('main')).fetch(req) };
