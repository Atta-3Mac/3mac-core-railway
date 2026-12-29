// Road engine network bridge: Dart calls globalThis.__roadFetch(url, bodyJson)
// -> Promise<string>. Body '' = GET. Timeout 3s like Python ROAD_TIMEOUT.
export function installRoadFetch(fetchFn = fetch) {
  globalThis.__roadFetch = async (url, body) => {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 3000);
    try {
      const r = await fetchFn(url, {
        method: body ? 'POST' : 'GET',
        headers: {
          'User-Agent': '3mak-delivery/1.0 (courier navigation for a small delivery app)',
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body || undefined,
        signal: ctl.signal,
      });
      const text = await r.text();
      if (!r.ok) throw new Error(`road fetch ${r.status}: ${text.slice(0, 120)}`);
      return text;
    } finally {
      clearTimeout(t);
    }
  };
}
