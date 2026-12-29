// Atta unified entry dockhosting: secret only from env MAC3_REPL_SECRET, never in code.
import { makeNodeCopy } from './node_copy.mjs';
export const copy = makeNodeCopy({ selfId:'dockhosting', replSecret: process.env.MAC3_REPL_SECRET ?? null, dashboardToken: process.env.DASHBOARD_TOKEN ?? null, dbPath: process.env.MAC3_DB_FILE || './mac3.db' });
export default { fetch:(req,env)=>copy.handle(req) };

import http from 'node:http';
http.createServer(async(req,res)=>{const c=[];for await(const x of req)c.push(x);const r=await copy.handle(new Request('http://localhost'+req.url,{method:req.method,headers:req.headers,body:['GET','HEAD'].includes(req.method)?undefined:Buffer.concat(c)}));res.writeHead(r.status,Object.fromEntries(r.headers));res.end(Buffer.from(await r.arrayBuffer()));}).listen(process.env.PORT||process.env.SERVER_PORT||8080);
