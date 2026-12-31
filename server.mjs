// Atta: item 34 ACTIVATED platform entry — dockhosting (local bundle, NOT deployed).
// Explicit named change from the preserved full bundle: server.mjs now
// routes every request through the item34 no-falls guard after ready().
// Peers (preserved HOSTINGS registry), releases (preserved
// GithubReleases), replSecret (hosting environment only), and the
// durable baseline store (platform) are injected in
// item34/activated.mjs. No secret, key, account, or new live link is
// embedded. All other runtime files are preserved byte-for-byte.
import { makeNodeCopy } from './node_copy.mjs';
import { createActivated } from './item34/activated.mjs';
export const copy = makeNodeCopy({ selfId:'dockhosting', replSecret: process.env.MAC3_REPL_SECRET ?? null, dashboardToken: process.env.DASHBOARD_TOKEN ?? null, dbPath: process.env.MAC3_DB_FILE || './mac3.db' });
export const activated = createActivated({ copy, env: process.env, selfId: 'dockhosting' });
activated.ready().catch(() => {});
export default { fetch:(req,env)=>activated.handle(req) };

import http from 'node:http';
http.createServer(async(req,res)=>{const c=[];for await(const x of req)c.push(x);const r=await activated.handle(new Request('http://localhost'+req.url,{method:req.method,headers:req.headers,body:['GET','HEAD'].includes(req.method)?undefined:Buffer.concat(c)}));res.writeHead(r.status,Object.fromEntries(r.headers));res.end(Buffer.from(await r.arrayBuffer()));}).listen(process.env.PORT||process.env.SERVER_PORT||8080);
