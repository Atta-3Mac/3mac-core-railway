// Shared push helpers: one place decides what counts as an order event, so the
// Durable Object and the Node host broadcast the same shape.
//
// The channel is additive. It never changes a request, a response, a status
// code or a route: it only observes responses that the server already produced
// and repeats the interesting part to whoever is listening.

export const STREAM_PATH = '/api/v2/stream';

const MUTATING = new Set(['POST', 'PATCH', 'PUT', 'DELETE']);

/// True when this request is one whose result a client would want pushed.
export function isOrderMutation(method, pathname) {
  return MUTATING.has(method) && /order/i.test(pathname);
}

/// Pull {id, status} out of an order response without assuming the envelope.
export function orderEvent(bodyText, pathname) {
  let v;
  try {
    v = JSON.parse(bodyText);
  } catch {
    return null;
  }
  const pick = (o) => {
    if (!o || typeof o !== 'object') return null;
    const id = o.id ?? o.orderId ?? o.order?.id;
    const status = o.status ?? o.order?.status ?? o.state;
    return typeof id === 'string' && id ? { id, status: typeof status === 'string' ? status : null } : null;
  };
  const direct = pick(v);
  if (direct) return direct;
  for (const k of ['order', 'data', 'result']) {
    const nested = pick(v?.[k]);
    if (nested) return nested;
  }
  return { id: null, status: null };
}

/// The frame every client receives. `type: 'order'` means "something about
/// this order changed, re-read it"; `id` and `status` are the fast path.
export function orderFrame(method, pathname, bodyText, now = new Date()) {
  const ev = orderEvent(bodyText, pathname);
  return {
    type: 'order',
    id: ev?.id ?? null,
    status: ev?.status ?? null,
    method,
    path: pathname,
    at: now.toISOString(),
  };
}

export function helloFrame(now = new Date()) {
  return { type: 'hello', channel: STREAM_PATH, at: now.toISOString() };
}

// Python WS path (main.py do_GET startswith /v1/ws, ticket one-use 60s).
export const WS_PATH = '/v1/ws';
// sync_events scope_id role map (contract in sync_delta docstring):
export const ROLE_SCOPE = { customer: 1, restaurant: 2, courier: 3, admin: 4 };

export function scopeMatches(event, who) {
  if (!event || !who) return false;
  if (event.scope === 'public') return true;
  if (event.scope === 'user') {
    return Number(who.user_id) > 0 && Number(event.scope_id) === Number(who.user_id);
  }
  if (event.scope === 'role') {
    return ROLE_SCOPE[who.role] != null && Number(event.scope_id) === ROLE_SCOPE[who.role];
  }
  return false;
}

export function syncFrame(row) {
  let payload = {};
  try { payload = JSON.parse(row.payload ?? '{}'); } catch { payload = {}; }
  if (!payload || typeof payload !== 'object') payload = {};
  return {
    type: 'sync', seq: Number(row.seq ?? 0), event_id: row.event_id ?? '',
    entity_type: row.entity_type ?? '', entity_id: Number(row.entity_id ?? 0),
    op: row.op ?? 'upsert', payload, at: Number(row.created_at ?? 0),
  };
}
