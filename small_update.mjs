// Atta: آلية التحديث الصغير بتاعة 3Mac — نقطة النشر على الاستضافات.
// التحديث الصغير ملف كود مترجم (.evc) موقّع بمفتاحنا، بيتنشر كأصل
// في إصدار GitHub بتاعنا (زي ملفات APK بالظبط)، وكل استضافة من
// العشرة بتقدمه للتطبيق من عندها. التطبيق بيتحقق من البصمة
// والتوقيع قبل ما يطبق، فمصدر الملف مش نقطة ثقة.
// الشكل: إصدار وسمه patch-<app>-<n> فيه manifest.json و patch_<n>.evc
export const SMALL_UPDATE_APPS = ['customer', 'partner', 'driver', 'admin'];
const TAG_RE = /^patch-(customer|partner|driver|admin)-(\d+)$/;

/// Pure: قائمة إصدارات -> أحدث تحديث صغير لكل تطبيق {app:{n,manifestUrl,fileUrl,fileName}}
export function smallUpdateCandidates(releases) {
  const out = {};
  for (const rel of releases ?? []) {
    if (!rel || rel.draft) continue;
    const m = String(rel.tag_name ?? '').match(TAG_RE);
    if (!m) continue;
    const app = m[1], n = Number.parseInt(m[2], 10);
    const assets = Array.isArray(rel.assets) ? rel.assets : [];
    const manifest = assets.find(a => a?.name === 'manifest.json');
    const file = assets.find(a => a?.name === `patch_${n}.evc`);
    if (!manifest?.browser_download_url || !file?.browser_download_url) continue;
    if (!out[app] || n > out[app].n) {
      out[app] = { n, manifestUrl: manifest.browser_download_url,
        fileUrl: file.browser_download_url, fileName: file.name };
    }
  }
  return out;
}

export class SmallUpdates {
  constructor({ fetchFn, env = {}, ttlMs = 300_000 } = {}) {
    this.fetchFn = fetchFn ?? fetch;
    this.repo = env.GITHUB_RELEASES_REPO || 'atta23538210/3mac-build-runner';
    this.token = env.GITHUB_RELEASES_TOKEN || env.GITHUB_TOKEN || null;
    this.ttlMs = ttlMs;
    this.cache = null; // {at, byApp}
  }

  async #byApp() {
    if (this.cache && Date.now() - this.cache.at < this.ttlMs)
      return this.cache.byApp;
    try {
      const r = await this.fetchFn(
        `https://api.github.com/repos/${this.repo}/releases?per_page=100`,
        { headers: { accept: 'application/vnd.github+json',
            ...(this.token ? { authorization: `Bearer ${this.token}` } : {}) },
          signal: AbortSignal.timeout(10000) });
      if (!r.ok) throw new Error(`github ${r.status}`);
      const byApp = smallUpdateCandidates(await r.json());
      this.cache = { at: Date.now(), byApp };
      return byApp;
    } catch {
      return this.cache?.byApp ?? {}; // قديم أحسن من مفيش
    }
  }

  /// GET /v1/small-update/<app>/manifest.json أو /patch_<n>.evc
  async handle(app, fileName) {
    if (!SMALL_UPDATE_APPS.includes(app)) return null;
    const cand = (await this.#byApp())[app];
    if (!cand) return null;
    const url = fileName === 'manifest.json' ? cand.manifestUrl
      : fileName === cand.fileName ? cand.fileUrl : null;
    if (!url) return null;
    const r = await this.fetchFn(url, { signal: AbortSignal.timeout(15000) });
    if (!r.ok) return null;
    const body = await r.arrayBuffer();
    return new Response(body, { status: 200, headers: {
      'content-type': fileName.endsWith('.json')
        ? 'application/json' : 'application/octet-stream',
      'cache-control': 'public, max-age=60',
      'x-3mac-patch-version': String(cand.n) } });
  }
}
