// GET /v1/app/latest source: GitHub Releases of atta23538210/3mac-build-runner
// (env GITHUB_RELEASES_REPO overrides, GITHUB_RELEASES_TOKEN or
// GITHUB_TOKEN authenticates a private repo; never logged/returned).
//
// Release shape expected (either or both, manifest wins):
// 1) a `manifest.json` asset in the Python updates.py shape
//    {apps:{customer:{version_code,version_name,file,sha256,notes,
//    min_version_code,published_at},...}} plus the named .apk asset.
// 2) bare `<app>-<version_code>.apk` assets (customer/partner/
//    driver/admin), version_name from the tag.
// Output rel = Python updates.release() shape, path = the asset's
// browser_download_url (absolute https; updater service.dart:117
// resolves absolute paths as-is), plus `url` alias of the same.
// No matching asset / version_code<=0 = no release for that app
// (Python rule: never announce a version whose file is missing).
// Drafts are never announced; apk-* prereleases are the channel.
export const RELEASE_APPS = ['customer', 'partner', 'driver', 'admin'];
export const DEFAULT_RELEASES_REPO = 'atta23538210/3mac-build-runner';
// Python APP_LATEST_TTL=60 read a local file; GitHub unauthenticated
// is 60 req/h, so cache 300s and serve stale on upstream error.
export const RELEASES_TTL_MS = 300_000;

const SHA256_RE = /^[0-9a-f]{64}$/i;
const APK_RE = /^(?:3mac-)?(customer|partner|driver|admin)-(\d+)\.apk$/i;

function intOf(v) {
  const n = Number.parseInt(String(v ?? ''), 10);
  return Number.isFinite(n) ? n : 0;
}
function shaOf(entry, asset) {
  const fromEntry = String(entry?.sha256 ?? '').trim().toLowerCase();
  if (SHA256_RE.test(fromEntry)) return fromEntry;
  const digest = String(asset?.digest ?? '').trim().toLowerCase();
  const m = digest.match(/^sha256:([0-9a-f]{64})$/);
  return m ? m[1] : '';
}
function epochOf(v) {
  if (typeof v === 'number' && v > 0) return Math.floor(v);
  const t = Date.parse(String(v ?? ''));
  return Number.isFinite(t) ? Math.floor(t / 1000) : 0;
}
function relOf({ app, entry, asset, release, versionCode, versionName }) {
  const url = String(asset?.browser_download_url ?? '');
  if (!url || versionCode <= 0) return null;
  return {
    version_code: versionCode,
    version_name: String(versionName || (app === 'admin' ? '0.2.0' : '0.1.0')),
    path: url,
    sha256: shaOf(entry, asset),
    size: intOf(asset?.size) || intOf(entry?.size),
    notes: String(entry?.notes ?? '').slice(0, 2000),
    min_version_code: Math.max(0, intOf(entry?.min_version_code)),
    published_at: epochOf(entry?.published_at) || epochOf(release?.published_at),
  };
}

/// Pure: one release (+ its parsed manifest or null) -> {app: rel}.
export function candidatesFromRelease(release, manifest) {
  const out = {};
  if (!release || release.draft) return out; // apk-* releases are prereleases
  const assets = Array.isArray(release.assets) ? release.assets : [];
  const byName = new Map(assets.map((a) => [String(a?.name ?? ''), a]));
  const tag = String(release.tag_name ?? '').replace(/^v/i, '');
  const apps = manifest && typeof manifest === 'object' ? manifest.apps : null;
  if (apps && typeof apps === 'object') {
    for (const app of RELEASE_APPS) {
      const entry = apps[app];
      if (!entry || typeof entry !== 'object') continue;
      const file = String(entry.file ?? '').split('/').pop();
      const rel = relOf({
        app, entry, asset: byName.get(file), release,
        versionCode: intOf(entry.version_code),
        versionName: entry.version_name,
      });
      if (rel) out[app] = rel;
    }
    if (Object.keys(out).length) return out; // manifest is truth
  }
  for (const asset of assets) {
    const m = String(asset?.name ?? '').match(APK_RE);
    if (!m) continue;
    const app = m[1].toLowerCase();
    const rel = relOf({
      app, entry: null, asset, release,
      versionCode: intOf(m[2]) || intOf(tag.match(/\d+/)?.[0]),
      versionName: /^\d+\.\d+/.test(tag) ? tag : '',
    });
    if (rel && (!out[app] || rel.version_code > out[app].version_code)) {
      out[app] = rel;
    }
  }
  return out;
}

/// Pure: [{release, manifest}] -> best {app: rel} (highest
/// version_code, tie = newest published_at).
export function pickLatest(pairs) {
  const best = {};
  for (const { release, manifest } of pairs ?? []) {
    for (const [app, rel] of Object.entries(
      candidatesFromRelease(release, manifest))) {
      const cur = best[app];
      if (!cur || rel.version_code > cur.version_code ||
          (rel.version_code === cur.version_code &&
           rel.published_at > cur.published_at)) best[app] = rel;
    }
  }
  return best;
}

export class GithubReleases {
  constructor({ fetchFn, env = {}, nowFn = () => Date.now() } = {}) {
    this._fetch = fetchFn ?? ((...a) => fetch(...a));
    this.repo = String(env.GITHUB_RELEASES_REPO || DEFAULT_RELEASES_REPO)
      .trim().replace(/^\/+|\/+$/g, '');
    this._token = String(
      env.GITHUB_RELEASES_TOKEN || env.GITHUB_TOKEN || '').trim();
    this._now = nowFn;
    this._cache = null; // {at, apps} — also the stale fallback
    this._inflight = null;
  }

  _headers(accept) {
    return {
      accept,
      'user-agent': '3mac-server (app/latest)',
      'x-github-api-version': '2022-11-28',
      ...(this._token ? { authorization: `Bearer ${this._token}` } : {}),
    };
  }

  async _getJson(url, accept = 'application/vnd.github+json') {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 5000);
    try {
      const r = await this._fetch(url, {
        headers: this._headers(accept), signal: ctl.signal });
      if (!r.ok) throw new Error(`github ${r.status}`);
      return await r.json();
    } finally { clearTimeout(t); }
  }

  async _fetchPeers() {
    // GitHub unauthenticated API is 60 req/h per egress IP; Cloudflare
    // egress is shared, so a cold copy can be rate-limited while peers
    // already know latest. Fall back to peer hostings' latest (same
    // signed group state) instead of answering NO_RELEASE.
    const peers = [
      'https://3mac-core.at752ta.workers.dev',
      'https://mac3-serverless.752atta.workers.dev',
      'https://3mac-core.vercel.app',
    ];
    const out = {};
    for (const base of peers) {
      for (const app of RELEASE_APPS) {
        if (out[app]) continue;
        try {
          const d = await this._getJson(`${base}/v1/app/latest?app=${app}`);
          const rel = d?.latest;
          if (rel && intOf(rel.version_code) > 0 && rel.path) out[app] = rel;
        } catch { /* try next peer */ }
      }
      if (Object.keys(out).length === RELEASE_APPS.length) break;
    }
    if (!Object.keys(out).length) throw new Error('peers latest empty');
    return out;
  }

  async _fetchAll() {
    try {
      return await this._fetchGithub();
    } catch {
      return this._fetchPeers();
    }
  }

  async _fetchGithub() {
    const releases = await this._getJson(
      `https://api.github.com/repos/${this.repo}/releases?per_page=20`);
    if (!Array.isArray(releases)) throw new Error('github releases shape');
    const live = releases.filter((r) => r && !r.draft);
    // Manifest assets only, capped: newest releases first (API order).
    const pairs = await Promise.all(live.map(async (release, i) => {
      const asset = i < 10 ? (release.assets ?? []).find(
        (a) => String(a?.name ?? '').toLowerCase() === 'manifest.json') : null;
      if (!asset) return { release, manifest: null };
      try {
        // Private repo: asset API url + octet-stream; public:
        // browser_download_url works without a token too.
        const url = this._token && asset.url
          ? asset.url : asset.browser_download_url;
        const manifest = await this._getJson(
          url, 'application/octet-stream');
        return { release, manifest };
      } catch { return { release, manifest: null }; }
    }));
    return pickLatest(pairs);
  }

  /// {app: rel} — cached RELEASES_TTL_MS, stale on upstream error,
  /// {} when GitHub is unreachable and nothing was ever fetched.
  async all() {
    if (this._cache && this._now() - this._cache.at < RELEASES_TTL_MS) {
      return this._cache.apps;
    }
    this._inflight ??= (async () => {
      try {
        const apps = await this._fetchAll();
        this._cache = { at: this._now(), apps };
      } catch {
        // Keep stale apps; stamp the attempt so a GitHub outage is
        // retried at most once per TTL, not once per app open.
        this._cache = { at: this._now(), apps: this._cache?.apps ?? {} };
      } finally { this._inflight = null; }
      return this._cache.apps;
    })();
    return this._inflight;
  }

  async latest(app) {
    return (await this.all())[app] ?? null;
  }
}
