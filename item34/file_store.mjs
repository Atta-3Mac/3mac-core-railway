// Atta: durable last-known-good store for Node hostings (item 34).
// Atomic replace (write temp + rename) so a crash mid-write can never
// leave a torn baseline. Cloudflare/Supabase copies must inject their
// native durable store (DO/KV/DB) with the same {get,set} shape.
import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export function makeFileStore(path) {
  let data = {};
  try { data = JSON.parse(readFileSync(path, 'utf8')) || {}; }
  catch { data = {}; }
  return {
    get: (k) => data[k],
    set: (k, v) => {
      data[k] = v;
      mkdirSync(dirname(path), { recursive: true });
      const tmp = `${path}.tmp-${process.pid}`;
      writeFileSync(tmp, JSON.stringify(data));
      renameSync(tmp, path);
    },
  };
}
