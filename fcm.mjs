// FCM HTTP v1 sender (Stage 6): service-account OAuth2 via WebCrypto
// RS256 JWT, access-token cache, structured results. No credentials or
// network in tests: fetch is injected, key comes from the caller
// (Workers secret / env at wiring time, never hard-coded here).
//
// sendMessage({token, notification?, data?, android?, apns?, webpush?})
//   -> {ok:true, name, status}
//   -> {ok:false, stage:'oauth'|'send'|'validate', status, errorCode,
//       message, invalidToken, retryable}
// invalidToken = token is dead (UNREGISTERED / INVALID_ARGUMENT on the
// registration token): caller should delete it from device_tokens.

const OAUTH_URL = 'https://oauth2.googleapis.com/token';
const SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
const INVALID_CODES = new Set(['UNREGISTERED', 'INVALID_ARGUMENT']);
const RETRYABLE_CODES = new Set([
  'QUOTA_EXCEEDED', 'UNAVAILABLE', 'INTERNAL', 'RESOURCE_EXHAUSTED',
]);

function b64url(bytes) {
  let bin = '';
  for (const b of new Uint8Array(bytes)) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function pemToDer(pem) {
  const body = String(pem)
    .replace(/\\n/g, '\n')
    .replace(/-----BEGIN [^-]+-----/g, '')
    .replace(/-----END [^-]+-----/g, '')
    .replace(/\s+/g, '');
  const bin = atob(body);
  const der = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) der[i] = bin.charCodeAt(i);
  return der.buffer;
}

export function isInvalidTokenResult(r) {
  return !!r && r.ok === false && r.invalidToken === true;
}

export function createFcmSender({ serviceAccount, fetchFn, now } = {}) {
  const sa = serviceAccount ?? {};
  if (!sa.project_id || !sa.client_email || !sa.private_key) {
    throw new Error(
      'fcm: serviceAccount needs project_id, client_email, private_key');
  }
  const doFetch = fetchFn ?? ((...a) => globalThis.fetch(...a));
  const clock = now ?? (() => Date.now());
  const subtle = globalThis.crypto.subtle;

  let keyPromise = null;
  let cached = null; // {token, expiresAtMs}
  let inflight = null; // shared oauth exchange promise

  function importKey() {
    keyPromise ??= subtle.importKey(
      'pkcs8', pemToDer(sa.private_key),
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
    return keyPromise;
  }

  async function makeJwt() {
    const iat = Math.floor(clock() / 1000);
    const header = { alg: 'RS256', typ: 'JWT' };
    if (sa.private_key_id) header.kid = sa.private_key_id;
    const claims = {
      iss: sa.client_email, sub: sa.client_email,
      aud: OAUTH_URL, scope: SCOPE, iat, exp: iat + 3600,
    };
    const enc = new TextEncoder();
    const unsigned =
      `${b64url(enc.encode(JSON.stringify(header)))}.` +
      b64url(enc.encode(JSON.stringify(claims)));
    const sig = await subtle.sign(
      { name: 'RSASSA-PKCS1-v1_5' }, await importKey(), enc.encode(unsigned));
    return `${unsigned}.${b64url(sig)}`;
  }

  async function exchange() {
    const assertion = await makeJwt();
    const resp = await doFetch(OAUTH_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion,
      }).toString(),
    });
    const body = await resp.json().catch(() => ({}));
    if (!resp.ok || !body.access_token) {
      const err = new Error(
        `oauth ${resp.status}: ${body.error ?? 'no access_token'}`);
      err.status = resp.status;
      err.errorCode = typeof body.error === 'string' ? body.error : 'OAUTH';
      throw err;
    }
    const ttlMs = Math.max(0, (Number(body.expires_in) || 3600) - 60) * 1000;
    cached = { token: body.access_token, expiresAtMs: clock() + ttlMs };
    return cached.token;
  }

  function accessToken() {
    if (cached && clock() < cached.expiresAtMs) {
      return Promise.resolve(cached.token);
    }
    inflight ??= exchange().finally(() => { inflight = null; });
    return inflight;
  }

  function fail(stage, status, errorCode, message) {
    return {
      ok: false, stage, status: status ?? 0,
      errorCode: errorCode ?? 'UNKNOWN', message: String(message ?? ''),
      invalidToken: INVALID_CODES.has(errorCode),
      retryable: RETRYABLE_CODES.has(errorCode) || status >= 500,
    };
  }

  async function postSend(access, message) {
    const resp = await doFetch(
      `https://fcm.googleapis.com/v1/projects/${sa.project_id}/messages:send`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${access}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ message }),
      });
    const body = await resp.json().catch(() => ({}));
    return { resp, body };
  }

  async function sendMessage(input = {}) {
    const token = typeof input.token === 'string' ? input.token.trim() : '';
    if (!token) {
      return fail('validate', 400, 'INVALID_ARGUMENT', 'token مطلوب');
    }
    const message = { token };
    if (input.notification) message.notification = input.notification;
    if (input.data) {
      // FCM v1 data values must be strings.
      message.data = Object.fromEntries(
        Object.entries(input.data).map(([k, v]) => [k, String(v)]));
    }
    for (const k of ['android', 'apns', 'webpush']) {
      if (input[k]) message[k] = input[k];
    }
    let access;
    try {
      access = await accessToken();
    } catch (e) {
      return fail('oauth', e.status, e.errorCode ?? 'OAUTH', e.message);
    }
    try {
      let { resp, body } = await postSend(access, message);
      if (resp.status === 401) {
        // Stale/revoked access token: drop cache, one fresh retry.
        cached = null;
        access = await accessToken();
        ({ resp, body } = await postSend(access, message));
      }
      if (resp.ok) return { ok: true, name: body.name ?? null, status: resp.status };
      const err = body.error ?? {};
      const detail = Array.isArray(err.details)
        ? err.details.find((d) => d && d.errorCode)
        : null;
      return fail('send', resp.status,
        detail?.errorCode ?? err.status ?? 'UNKNOWN',
        err.message ?? `fcm ${resp.status}`);
    } catch (e) {
      return fail('send', e.status, e.errorCode ?? 'NETWORK', e.message);
    }
  }

  return { sendMessage, projectId: sa.project_id };
}
