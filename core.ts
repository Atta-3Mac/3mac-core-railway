// Atta unified entry supabase: secret only from env MAC3_REPL_SECRET, never in code.
// Supabase Edge (Deno): secrets from Deno.env, prefix stripped
// in deno_copy; full app DB when node:sqlite loads, else named
// degraded mode (dashboard+latest local, app API proxied).
import { makeDenoCopy } from './deno_copy.mjs';
const copy = await makeDenoCopy({ selfId:'supabase' });
Deno.serve((req) => copy.handle(req));
