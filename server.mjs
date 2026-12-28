// Atta: 3Mac dashboard core — one logic, Web APIs only (fetch/Request/Response).
// No Cloudflare-only storage (no D1/KV) so it runs unchanged on every hosting.
// State is injected: pass a store {get,set} ; default is in-memory (per-instance).

const HOSTINGS = [
  { id:'cloudflare', name:'Cloudflare', rank:1, kind:'compute', base:'https://mac3-serverless.752atta.workers.dev', health:'https://mac3-serverless.752atta.workers.dev/v1/edit-requests' }, // /health 404 on current worker until dashboard core published there
  { id:'vercel',     name:'Vercel',     rank:2, kind:'compute', base:'https://3mac-core.vercel.app', health:'https://3mac-core.vercel.app/health' },
  { id:'netlify',    name:'Netlify',    rank:3, kind:'compute', base:'https://3mac-core.netlify.app', health:'https://3mac-core.netlify.app/health' },
  { id:'snapdeploy', name:'SnapDeploy', rank:4, kind:'compute', base:'https://3mac-back4app-f473e.containers.snapdeploy.app', health:'https://3mac-back4app-f473e.containers.snapdeploy.app/health' }, // free tier sleeps: first probe may 503 while waking
  { id:'cloady',     name:'Cloady',     rank:5, kind:'compute', base:'https://3mac-core-d2023q77-mahmoud-ahmed.cloady.cc', health:'https://3mac-core-d2023q77-mahmoud-ahmed.cloady.cc/health' },
  { id:'supabase',   name:'Supabase',   rank:6, kind:'compute', base:'https://bgvpkvoznjfozspapufu.supabase.co/functions/v1/core', health:'https://bgvpkvoznjfozspapufu.supabase.co/functions/v1/core/health' }, // Deno replacement, Deno signups closed
  { id:'firebase',   name:'Firebase',   rank:7, kind:'static',  base:'https://mac-core.web.app', health:'https://mac-core.web.app/' },
  { id:'ghpages',    name:'GitHub Pages',rank:8, kind:'static', base:'https://atta23538210.github.io/3mac-static', health:'https://atta23538210.github.io/3mac-static/' },
  // Back4App deleted 2026-12-27 by Mahmoud's order — never listed. Deno closed signups — replaced by Supabase.
];

const APPS = [
  { id:'customer', name:'العميل',  build:146, apkBytes:59951552, liveVersion:9017 },
  { id:'admin',    name:'الأدمن',  build:153, apkBytes:59879744, liveVersion:9320 },
  { id:'driver',   name:'الطيار',  build:154, apkBytes:57814286, liveVersion:9214 },
  { id:'partner',  name:'المطعم',  build:155, apkBytes:59244843, liveVersion:9114 },
];

function makeStore() {
  const m = new Map();
  return { get:(k)=>m.get(k), set:(k,v)=>m.set(k,v) };
}

function makeDashboard(store = makeStore(), opts = {}) {
  const token = opts.token ?? null; // set same DASHBOARD_TOKEN on every hosting + dashboard app
  if (!store.get('active')) store.set('active', 'cloudflare');
  if (!store.get('builds')) store.set('builds', []);
  if (!store.get('edits')) store.set('edits', []);
  if (!store.get('alerts')) store.set('alerts', []);
  if (!store.get('log')) store.set('log', []);

  const log = (event, detail) => {
    const l = store.get('log'); l.push({ at:new Date().toISOString(), event, detail });
    store.set('log', l.slice(-500));
  };
  const alert = (text) => {
    const a = store.get('alerts'); a.push({ at:new Date().toISOString(), text, seen:false });
    store.set('alerts', a.slice(-100)); log('alert', text);
  };

  async function probe(h, fetchFn) {
    if (!h.health) return { ...h, up:false, reason:'not-published' };
    let last;
    for (let attempt=0; attempt<2; attempt++) { // 2nd attempt covers SnapDeploy wake-up 503
      try {
        const r = await fetchFn(h.health, { signal: AbortSignal.timeout(8000) });
        if (r.ok && h.kind==='compute') {
          const body = await r.clone?.().json().catch(()=>null);
          // legacy Cloudflare /v1/edit-requests has no ok field: absent ok + HTTP 200 counts as up
          if (body && 'ok' in body && body.ok !== true) { last={...h,up:false,status:r.status,reason:'ok!=true'}; continue; }
        }
        last = { ...h, up: r.ok, status: r.status };
        if (r.ok) return last;
        if (r.status === 503 && attempt === 0) await new Promise(res=>setTimeout(res,2500)); // waking container
      } catch (e) { last = { ...h, up:false, reason:String(e).slice(0,80) }; }
    }
    return last;
  }

  const authed = (request) => !token || request.headers.get('x-3mac-token') === token;

  // Broadcast active-hosting change to every other compute hosting so all instances agree.
  async function broadcast(toId, fetchFn) {
    const results = {};
    await Promise.all(HOSTINGS.filter(h=>h.kind==='compute' && h.base).map(async h=>{
      try {
        const r = await fetchFn(h.base + '/v1/transfer-sync', { method:'POST',
          headers:{'content-type':'application/json', ...(token?{'x-3mac-token':token}:{})},
          body: JSON.stringify({ to: toId }), signal: AbortSignal.timeout(5000) });
        results[h.id] = r.status;
      } catch(e){ results[h.id] = String(e).slice(0,60); }
    }));
    return results;
  }

  async function handle(request, fetchFn = fetch) {
    const url = new URL(request.url);
    const p = url.pathname;

    if (p === '/health') return Response.json({ ok:true, service:'3mac' });

    if (p === '/v1/status' && request.method === 'GET') {
      const hostings = [];
      for (const h of HOSTINGS) hostings.push(await probe(h, fetchFn));
      return Response.json({
        ok:true, active: store.get('active'), apps: APPS,
        builds: store.get('builds').slice(-20),
        edits: store.get('edits').slice(-50),
        hostings, alerts: store.get('alerts').filter(a=>!a.seen),
      });
    }

    if (p === '/v1/builds' && request.method === 'POST') {
      if (!authed(request)) return Response.json({ok:false,error:'unauthorized'},{status:401});
      const b = await request.json().catch(()=>null);
      if (!b || !b.app || !b.result) return Response.json({ok:false,error:'app+result required'},{status:400});
      const builds = store.get('builds'); builds.push({ ...b, at:new Date().toISOString() });
      store.set('builds', builds.slice(-200));
      alert(`بناء ${b.app} رقم ${b.number ?? '?'}: ${b.result}${b.failedStep ? ' — وقف عند '+b.failedStep : ''}`);
      return Response.json({ ok:true, count: builds.length });
    }

    if (p === '/v1/edit-requests' && request.method === 'GET')
      return Response.json({ edit_requests: store.get('edits') });

    if (p === '/v1/hostings' && request.method === 'GET') {
      const hostings = [];
      for (const h of HOSTINGS) hostings.push(await probe(h, fetchFn));
      return Response.json({ ok:true, active: store.get('active'), hostings });
    }

    // Apps resolve where to talk: active first, then ranked fallbacks.
    if (p === '/v1/active' && request.method === 'GET') {
      const active = HOSTINGS.find(h=>h.id===store.get('active'));
      const fallbacks = HOSTINGS.filter(h=>h.kind==='compute' && h.id!==active.id).map(h=>({id:h.id,base:h.base,rank:h.rank}));
      return Response.json({ ok:true, active: active.id, base: active.base, fallbacks });
    }

    // Internal sync from another hosting instance (no re-broadcast).
    if (p === '/v1/transfer-sync' && request.method === 'POST') {
      if (!authed(request)) return Response.json({ok:false,error:'unauthorized'},{status:401});
      const body = await request.json().catch(()=>null);
      const target = HOSTINGS.find(h => h.id === body?.to && h.kind==='compute');
      if (!target) return Response.json({ ok:false, error:'unknown hosting' }, { status:400 });
      const from = store.get('active'); store.set('active', target.id); store.set('fails',0);
      log('transfer-sync', { from, to: target.id });
      return Response.json({ ok:true, from, to: target.id });
    }

    // One-tap transfer: POST {to:"netlify"} — probe target, switch only if up, else keep + alert.
    if (p === '/v1/transfer' && request.method === 'POST') {
      if (!authed(request)) return Response.json({ok:false,error:'unauthorized'},{status:401});
      const body = await request.json().catch(()=>null);
      const target = HOSTINGS.find(h => h.id === body?.to);
      if (!target) return Response.json({ ok:false, error:'unknown hosting' }, { status:400 });
      if (target.kind !== 'compute')
        return Response.json({ ok:false, error:'static hosting cannot run core' }, { status:400 });
      const from = store.get('active');
      const check = await probe(target, fetchFn);
      if (!check.up) {
        alert(`النقل إلى ${target.name} فشل: مش شغالة، فضلنا على ${from}`);
        log('transfer-failed', { from, to: target.id });
        return Response.json({ ok:false, from, to:target.id, reason: check.reason ?? check.status }, { status:502 });
      }
      store.set('active', target.id); store.set('fails',0);
      alert(`اتنقلنا من ${from} إلى ${target.name} ✅`);
      log('transfer', { from, to: target.id });
      const synced = await broadcast(target.id, fetchFn);
      return Response.json({ ok:true, from, to: target.id, base: target.base, synced });
    }

    // Auto-failover check: if active is down 3 probes in a row, move to next ranked compute hosting that is up.
    if (p === '/v1/failover-check' && request.method === 'POST') {
      if (!authed(request)) return Response.json({ok:false,error:'unauthorized'},{status:401});
      const active = HOSTINGS.find(h => h.id === store.get('active'));
      const check = await probe(active, fetchFn);
      const fails = check.up ? 0 : (store.get('fails') ?? 0) + 1;
      store.set('fails', fails);
      if (fails < 3) return Response.json({ ok:true, active: active.id, up: check.up, fails });
      for (const h of HOSTINGS.filter(x=>x.kind==='compute' && x.id!==active.id)) {
        const c = await probe(h, fetchFn);
        if (c.up) {
          store.set('active', h.id); store.set('fails', 0);
          alert(`الاستضافة ${active.name} وقعت، اتنقلنا تلقائيًا إلى ${h.name}`);
          log('failover', { from: active.id, to: h.id });
          const synced = await broadcast(h.id, fetchFn);
          return Response.json({ ok:true, moved:true, from: active.id, to: h.id, base: h.base, synced });
        }
      }
      alert('كل الاستضافات واقعة');
      return Response.json({ ok:false, moved:false, error:'all down' }, { status:502 });
    }

    if (p === '/v1/alerts' && request.method === 'GET')
      return Response.json({ ok:true, alerts: store.get('alerts').filter(a=>!a.seen) });
    if (p === '/v1/alerts/seen' && request.method === 'POST') {
      store.set('alerts', store.get('alerts').map(a=>({...a, seen:true})));
      return Response.json({ ok:true });
    }
    if (p === '/v1/log' && request.method === 'GET')
      return Response.json({ ok:true, log: store.get('log').slice(-100) });

    return Response.json({ ok:true, service:'3mac', path:p });
  }
  return { handle, store };
}

import http from 'node:http';
const dash = makeDashboard(makeStore(), { token: process.env.DASHBOARD_TOKEN ?? null });
http.createServer(async (req,res)=>{
  const chunks=[]; for await (const c of req) chunks.push(c);
  const r = await dash.handle(new Request('http://localhost'+req.url,{method:req.method,headers:req.headers,body:['GET','HEAD'].includes(req.method)?undefined:Buffer.concat(chunks)}));
  res.writeHead(r.status, Object.fromEntries(r.headers)); res.end(await r.text());
}).listen(process.env.PORT||8080);
