// Atta: 3Mac dashboard core — one logic, Web APIs only (fetch/Request/Response).
// Runs unchanged on every hosting: no Cloudflare-only storage (no D1/KV).
// State is injected: pass a store {get,set}; default is in-memory (per-instance).
// Easy-use contract: every reply carries `messageAr` (one simple Arabic line),
// /v1/status carries a ready-made `summary`, hostings are probed in parallel
// with `latencyMs`, and a transfer to the already-active hosting is a safe no-op.

const HOSTINGS = [
  { id:'cloudflare',  name:'Cloudflare',  rank:1, kind:'compute', base:'https://mac3-serverless.752atta.workers.dev', health:'https://mac3-serverless.752atta.workers.dev/v1/edit-requests' }, // /health 404 on current worker until dashboard core published there
  { id:'vercel',      name:'Vercel',      rank:2, kind:'compute', base:'https://3mac-core.vercel.app', health:'https://3mac-core.vercel.app/health' },
  { id:'netlify',     name:'Netlify',     rank:3, kind:'compute', base:'https://3mac-core.netlify.app', health:'https://3mac-core.netlify.app/health' },
  { id:'snapdeploy',  name:'SnapDeploy',  rank:4, kind:'compute', base:'https://3mac-back4app-f473e.containers.snapdeploy.app', health:'https://3mac-back4app-f473e.containers.snapdeploy.app/health' }, // free tier sleeps: first probe may 503 while waking
  { id:'cloady',      name:'Cloady',      rank:5, kind:'compute', base:'https://3mac-core-d2023q77-mahmoud-ahmed.cloady.cc', health:'https://3mac-core-d2023q77-mahmoud-ahmed.cloady.cc/health' },
  { id:'supabase',    name:'Supabase',    rank:6, kind:'compute', base:'https://bgvpkvoznjfozspapufu.supabase.co/functions/v1/core', health:'https://bgvpkvoznjfozspapufu.supabase.co/functions/v1/core/health' },
  { id:'railway',     name:'Railway',     rank:7, kind:'compute', base:'https://3mac-core-railway-production.up.railway.app', health:'https://3mac-core-railway-production.up.railway.app/health' },
  { id:'reverhost',   name:'Reverhost',   rank:8, kind:'compute', base:'https://3mac-core-4c6136d2.reverhost.com', health:'https://3mac-core-4c6136d2.reverhost.com/health' },
  // Removed by Mahmoud's order: Firebase + GitHub Pages (static), Wispbyte (IP:port), Bot-Hosting (manual renewal).
  // Back4App deleted 2026-12-27 — never listed. Deno signups closed — replaced by Supabase.
];

const APPS = [
  { id:'customer', name:'العميل',  build:146, apkBytes:59951552, liveVersion:9017 },
  { id:'admin',    name:'الأدمن',  build:153, apkBytes:59879744, liveVersion:9320 },
  { id:'driver',   name:'الطيار',  build:154, apkBytes:57814286, liveVersion:9214 },
  { id:'partner',  name:'المطعم',  build:155, apkBytes:59244843, liveVersion:9114 },
].map(a => ({ ...a, apkSizeMB: Math.round(a.apkBytes / 1048576 * 100) / 100 }));

const BUILD_RESULTS = ['success', 'failed', 'failure', 'cancelled', 'running'];
const EDIT_STATUSES = ['جديد', 'شغالين عليه', 'خلص', 'مرفوض'];
const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET,POST,OPTIONS',
  'access-control-allow-headers': 'content-type,x-3mac-token',
};
const json = (body, status = 200) => Response.json(body, { status, headers: CORS });
const cleanText = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

function makeStore() {
  const m = new Map();
  return { get:(k)=>m.get(k), set:(k,v)=>m.set(k,v) };
}

function makeDashboard(store = makeStore(), opts = {}) {
  const token = opts.token ?? null; // set same DASHBOARD_TOKEN on every hosting + dashboard app
  const probeTimeoutMs = opts.probeTimeoutMs ?? 8000;
  const retryDelayMs = opts.retryDelayMs ?? 2500; // SnapDeploy wake-up wait
  const broadcastTimeoutMs = opts.broadcastTimeoutMs ?? 5000;

  // Migrate old/invalid state (e.g. a removed static hosting) to rank 1.
  if (!HOSTINGS.some(h => h.id === store.get('active'))) store.set('active', 'cloudflare');
  for (const k of ['builds', 'edits', 'alerts', 'log'])
    if (!Array.isArray(store.get(k))) store.set(k, []);
  if (typeof store.get('fails') !== 'number') store.set('fails', 0);

  const log = (event, detail) => {
    const l = store.get('log'); l.push({ at:new Date().toISOString(), event, detail });
    store.set('log', l.slice(-500));
  };
  const alert = (text) => {
    const a = store.get('alerts'); a.push({ at:new Date().toISOString(), text, seen:false });
    store.set('alerts', a.slice(-100)); log('alert', text);
  };
  const activeHosting = () => HOSTINGS.find(h => h.id === store.get('active')) ?? HOSTINGS[0];

  async function probe(h, fetchFn) {
    const started = Date.now();
    let last = { ...h, up:false, reason:'not-published' };
    for (let attempt = 0; attempt < 2; attempt++) { // 2nd attempt covers SnapDeploy wake-up 503
      try {
        const r = await fetchFn(h.health, { signal: AbortSignal.timeout(probeTimeoutMs) });
        if (r.ok) {
          let body = null;
          try { body = await r.clone?.().json(); } catch { body = null; }
          // legacy Cloudflare /v1/edit-requests has no ok field: absent ok + HTTP 200 counts as up
          if (body && 'ok' in body && body.ok !== true) {
            last = { ...h, up:false, status:r.status, reason:'ok!=true' };
            continue;
          }
          return { ...h, up:true, status:r.status, latencyMs: Date.now() - started,
                   stateAr:'شغالة' };
        }
        last = { ...h, up:false, status:r.status, reason:'HTTP ' + r.status };
        if (r.status === 503 && attempt === 0 && retryDelayMs > 0)
          await new Promise(res => setTimeout(res, retryDelayMs)); // waking container
      } catch (e) { last = { ...h, up:false, reason:String(e?.message ?? e).slice(0, 80) }; }
    }
    return { ...last, latencyMs: Date.now() - started, stateAr:'واقفة' };
  }
  // Parallel: status answers in the slowest single probe, not the sum of 8.
  const probeAll = (fetchFn) => Promise.all(HOSTINGS.map(h => probe(h, fetchFn)));

  const authed = (request) => {
    if (!token) return true;
    const given = request.headers.get('x-3mac-token') ?? '';
    if (given.length !== token.length) return false;
    let diff = 0;
    for (let i = 0; i < token.length; i++) diff |= given.charCodeAt(i) ^ token.charCodeAt(i);
    return diff === 0;
  };
  const unauthorized = () => json({ ok:false, error:'unauthorized',
    messageAr:'مش مصرح: التوكن ناقص أو غلط' }, 401);

  // Broadcast active-hosting change to every compute hosting so all instances agree.
  async function broadcast(toId, fetchFn) {
    const results = {};
    await Promise.all(HOSTINGS.map(async h => {
      try {
        const r = await fetchFn(h.base + '/v1/transfer-sync', { method:'POST',
          headers:{'content-type':'application/json', ...(token ? {'x-3mac-token':token} : {})},
          body: JSON.stringify({ to: toId }), signal: AbortSignal.timeout(broadcastTimeoutMs) });
        results[h.id] = r.status;
      } catch (e) { results[h.id] = String(e?.message ?? e).slice(0, 60); }
    }));
    return results;
  }

  function summary(hostings) {
    const up = hostings.filter(h => h.up).length;
    const active = activeHosting();
    const activeUp = hostings.find(h => h.id === active.id)?.up === true;
    const unseenAlerts = store.get('alerts').filter(a => !a.seen).length;
    const messageAr = !activeUp
      ? `الاستضافة الشغالة (${active.name}) واقفة — انقل بضغطة واحدة`
      : up === HOSTINGS.length ? 'كل حاجة شغالة'
      : `الشغل شغال على ${active.name}، وفيه ${HOSTINGS.length - up} استضافة واقفة`;
    return { allGood: activeUp && up === HOSTINGS.length, messageAr,
      active: active.id, activeName: active.name, activeUp,
      hostingsUp: up, hostingsDown: HOSTINGS.length - up, hostingsTotal: HOSTINGS.length,
      appsTotal: APPS.length, unseenAlerts };
  }

  async function handle(request, fetchFn = fetch) {
    const url = new URL(request.url);
    const p = url.pathname.replace(/\/+$/, '') || '/';
    const method = request.method;

    if (method === 'OPTIONS') return new Response(null, { status:204, headers:CORS });

    if (p === '/' || p === '/health') {
      if (method !== 'GET' && method !== 'HEAD') return json({ ok:false, error:'method not allowed', messageAr:'الطريقة دي مش مسموحة هنا' }, 405);
      return json({ ok:true, service:'3mac', active: store.get('active'),
        hostingsTotal: HOSTINGS.length, appsTotal: APPS.length,
        messageAr:'الخدمة شغالة' });
    }

    if (p === '/v1/status' && method === 'GET') {
      const hostings = await probeAll(fetchFn);
      const s = summary(hostings);
      return json({ ok:true, checkedAt: new Date().toISOString(),
        active: s.active, activeName: s.activeName, summary: s, apps: APPS,
        builds: store.get('builds').slice(-20),
        edits: store.get('edits').slice(-50),
        hostings, alerts: store.get('alerts').filter(a => !a.seen),
        messageAr: s.messageAr });
    }

    if (p === '/v1/hostings' && method === 'GET') {
      const hostings = await probeAll(fetchFn);
      const s = summary(hostings);
      return json({ ok:true, checkedAt: new Date().toISOString(),
        active: s.active, activeName: s.activeName, summary: s, hostings,
        messageAr: s.messageAr });
    }

    // Apps resolve where to talk: active first, then ranked fallbacks (7).
    if (p === '/v1/active' && method === 'GET') {
      const active = activeHosting();
      const fallbacks = HOSTINGS.filter(h => h.id !== active.id)
        .map(h => ({ id:h.id, name:h.name, base:h.base, rank:h.rank }));
      return json({ ok:true, active: active.id, activeName: active.name,
        base: active.base, fallbacks,
        messageAr:`الشغل شغال دلوقتي على ${active.name}` });
    }

    if (p === '/v1/builds' && method === 'GET')
      return json({ ok:true, builds: store.get('builds').slice(-20),
        messageAr:'آخر البناءات' });

    if (p === '/v1/builds' && method === 'POST') {
      if (!authed(request)) return unauthorized();
      const b = await request.json().catch(() => null);
      const app = APPS.find(a => a.id === b?.app || a.name === b?.app);
      const result = cleanText(b?.result, 30).toLowerCase();
      if (!app || !BUILD_RESULTS.includes(result))
        return json({ ok:false, error:'app+result required',
          apps: APPS.map(a => a.id), results: BUILD_RESULTS,
          messageAr:'لازم اسم تطبيق صح ونتيجة صح' }, 400);
      const number = Number.isInteger(b.number) && b.number >= 0 ? b.number : null;
      const failedStep = cleanText(b.failedStep, 120) || null;
      const builds = store.get('builds');
      builds.push({ app: app.id, appName: app.name, number, result, failedStep,
        at: new Date().toISOString() });
      store.set('builds', builds.slice(-200));
      const text = `بناء ${app.name} رقم ${number ?? '?'}: ${result === 'success' ? 'نجح' : result}${failedStep ? ' — وقف عند ' + failedStep : ''}`;
      alert(text);
      return json({ ok:true, count: builds.length, messageAr: text });
    }

    if (p === '/v1/edit-requests' && method === 'GET')
      return json({ ok:true, edit_requests: store.get('edits'),
        messageAr:'طلبات التعديل' });

    if (p === '/v1/edit-requests' && method === 'POST') {
      if (!authed(request)) return unauthorized();
      const b = await request.json().catch(() => null);
      const text = cleanText(b?.text ?? b?.title, 500);
      if (!text) return json({ ok:false, error:'text required',
        messageAr:'اكتب التعديل المطلوب الأول' }, 400);
      const edits = store.get('edits');
      const number = edits.reduce((m, e) => Math.max(m, e.number ?? 0), 0) + 1;
      edits.push({ number, text, status:'جديد', at: new Date().toISOString() });
      store.set('edits', edits.slice(-200));
      alert(`طلب تعديل جديد رقم ${number}: ${text}`);
      return json({ ok:true, number, messageAr:`اتسجل طلب التعديل رقم ${number}` });
    }

    if (p === '/v1/edit-requests/status' && method === 'POST') {
      if (!authed(request)) return unauthorized();
      const b = await request.json().catch(() => null);
      const edits = store.get('edits');
      const edit = edits.find(e => e.number === b?.number);
      if (!edit || !EDIT_STATUSES.includes(b?.status))
        return json({ ok:false, error:'number+status required', statuses: EDIT_STATUSES,
          messageAr:'لازم رقم تعديل موجود وحالة صح' }, 400);
      edit.status = b.status;
      store.set('edits', edits);
      alert(`التعديل رقم ${edit.number} بقى: ${edit.status}`);
      return json({ ok:true, number: edit.number, status: edit.status,
        messageAr:`التعديل رقم ${edit.number} بقى: ${edit.status}` });
    }

    // Internal sync from another hosting instance (no re-broadcast).
    if (p === '/v1/transfer-sync' && method === 'POST') {
      if (!authed(request)) return unauthorized();
      const body = await request.json().catch(() => null);
      const target = HOSTINGS.find(h => h.id === body?.to);
      if (!target) return json({ ok:false, error:'unknown hosting',
        messageAr:'الاستضافة دي مش موجودة في القائمة' }, 400);
      const from = store.get('active');
      store.set('active', target.id); store.set('fails', 0);
      log('transfer-sync', { from, to: target.id });
      return json({ ok:true, from, to: target.id,
        messageAr:`اتزامنّا على ${target.name}` });
    }

    // One-tap transfer: POST {to:"netlify"} — probe target first; switch only if
    // up, otherwise stay exactly where we are + alert. Already there = safe no-op.
    if (p === '/v1/transfer' && method === 'POST') {
      if (!authed(request)) return unauthorized();
      const body = await request.json().catch(() => null);
      const target = HOSTINGS.find(h => h.id === body?.to);
      if (!target) return json({ ok:false, error:'unknown hosting',
        hostings: HOSTINGS.map(h => h.id),
        messageAr:'اختار استضافة من القائمة' }, 400);
      const from = store.get('active');
      if (target.id === from)
        return json({ ok:true, already:true, from, to: target.id, base: target.base,
          messageAr:`إحنا أصلًا على ${target.name}، مفيش نقل` });
      const check = await probe(target, fetchFn);
      if (!check.up) {
        const messageAr = `النقل إلى ${target.name} فشل: واقفة، فضلنا على ${activeHosting().name} زي ما إحنا`;
        alert(messageAr);
        log('transfer-failed', { from, to: target.id, reason: check.reason ?? check.status });
        return json({ ok:false, from, to: target.id,
          reason: check.reason ?? check.status, messageAr }, 502);
      }
      store.set('active', target.id); store.set('fails', 0);
      const messageAr = `اتنقلنا من ${HOSTINGS.find(h => h.id === from)?.name ?? from} إلى ${target.name}`;
      alert(messageAr);
      log('transfer', { from, to: target.id });
      const synced = await broadcast(target.id, fetchFn);
      return json({ ok:true, from, to: target.id, base: target.base, synced, messageAr });
    }

    // Auto-failover: active down 3 probes in a row -> highest-ranked hosting that is up.
    if (p === '/v1/failover-check' && method === 'POST') {
      if (!authed(request)) return unauthorized();
      const active = activeHosting();
      const check = await probe(active, fetchFn);
      const fails = check.up ? 0 : (store.get('fails') ?? 0) + 1;
      store.set('fails', fails);
      if (fails < 3) return json({ ok:true, active: active.id, up: check.up, fails,
        messageAr: check.up ? `${active.name} شغالة` : `${active.name} واقفة (${fails} من 3)` });
      for (const h of HOSTINGS.filter(x => x.id !== active.id)) {
        const c = await probe(h, fetchFn);
        if (c.up) {
          store.set('active', h.id); store.set('fails', 0);
          const messageAr = `الاستضافة ${active.name} وقعت، اتنقلنا تلقائيًا إلى ${h.name}`;
          alert(messageAr);
          log('failover', { from: active.id, to: h.id });
          const synced = await broadcast(h.id, fetchFn);
          return json({ ok:true, moved:true, from: active.id, to: h.id,
            base: h.base, synced, messageAr });
        }
      }
      alert('كل الاستضافات واقعة');
      return json({ ok:false, moved:false, error:'all down',
        messageAr:'كل الاستضافات واقعة' }, 502);
    }

    if (p === '/v1/alerts' && method === 'GET')
      return json({ ok:true, alerts: store.get('alerts').filter(a => !a.seen),
        messageAr:'التنبيهات الجديدة' });
    if (p === '/v1/alerts/seen' && method === 'POST') {
      if (!authed(request)) return unauthorized();
      store.set('alerts', store.get('alerts').map(a => ({ ...a, seen:true })));
      return json({ ok:true, messageAr:'تمام، التنبيهات اتشافت' });
    }
    if (p === '/v1/log' && method === 'GET') {
      if (!authed(request)) return unauthorized();
      return json({ ok:true, log: store.get('log').slice(-100), messageAr:'السجل' });
    }

    const known = ['/v1/status','/v1/hostings','/v1/active','/v1/builds',
      '/v1/edit-requests','/v1/edit-requests/status','/v1/transfer',
      '/v1/transfer-sync','/v1/failover-check','/v1/alerts','/v1/alerts/seen','/v1/log'];
    if (known.includes(p))
      return json({ ok:false, error:'method not allowed', messageAr:'الطريقة دي مش مسموحة هنا' }, 405);
    return json({ ok:false, error:'not found', path:p, messageAr:'الصفحة دي مش موجودة' }, 404);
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
