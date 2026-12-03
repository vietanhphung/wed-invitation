#!/usr/bin/env node
/*
  Load test of the live gallery: N guests upload at the same time through the real guest path
  (Cognito guest credentials + the page's own SigV4 code), then we wait for the album to list them.

    node load-test.mjs run [photos=50] [guests=25]     uploads labelled "LOAD TEST" photos
    AWS_PROFILE=wedding AWS_REGION=us-east-2 node load-test.mjs clean     removes exactly those photos

  IDs are written to IDS_FILE before anything is uploaded; `clean` deletes only those keys.
*/
import fs from 'node:fs';
import vm from 'node:vm';
import crypto from 'node:crypto';
import sharp from 'sharp';

const IDS_FILE = process.env.IDS_FILE || '/tmp/gallery-load-test-ids.json';
const sandbox = { window: {} };
vm.runInNewContext(fs.readFileSync(new URL('../../intimate/gallery/config.js', import.meta.url), 'utf8'), sandbox);
const C = sandbox.window.GALLERY;
const store = new Map();
globalThis.localStorage = { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: k => store.delete(k) };
const { signS3, getCredentials } = await import('../../intimate/gallery/aws.js');

const sleep = ms => new Promise(r => setTimeout(r, ms));
const pct = (a, p) => a.length ? [...a].sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor(a.length * p))] : NaN;
const stats = a => `median ${(pct(a, .5) / 1000).toFixed(1)}s, p95 ${(pct(a, .95) / 1000).toFixed(1)}s, max ${(Math.max(...a) / 1000).toFixed(1)}s`;
const manifest = async () => {
  const r = await fetch(`https://${C.cdnDomain}/${C.photoPrefix}index.json`, { cache: 'no-store' });
  if (!r.ok) throw new Error(`manifest ${r.status}`);
  return (await r.json()).photos;
};

async function samplePhoto(i) { // 12 MP, phone-like file size, clearly labelled
  const w = 4032, h = 3024;
  const noise = await sharp({ create: { width: w / 2, height: h / 2, channels: 3, background: '#a08c7a', noise: { type: 'gaussian', mean: 128, sigma: 22 } } })
    .resize(w, h).jpeg().toBuffer();
  const label = Buffer.from(`<svg width="${w}" height="${h}"><rect y="1200" width="${w}" height="640" fill="#3a2e28"/><text x="50%" y="1640" font-size="380" font-family="Arial" fill="#fff" text-anchor="middle">LOAD TEST ${i}</text></svg>`);
  return sharp(noise).composite([{ input: label }]).jpeg({ quality: 92 }).toBuffer();
}

async function run(total, guests) {
  if (fs.existsSync(IDS_FILE)) throw new Error(`${IDS_FILE} exists: run "clean" for the previous test first`);
  const samples = await Promise.all([1, 2, 3, 4].map(samplePhoto));
  console.log(`samples: ${samples.map(b => (b.length / 1048576).toFixed(1) + ' MB').join(', ')}`);
  const before = await manifest();
  const jobs = Array.from({ length: total }, (_, i) => ({ id: crypto.randomUUID(), body: samples[i % samples.length] }));
  fs.writeFileSync(IDS_FILE, JSON.stringify(jobs.map(j => j.id)));

  const creds = [], credMs = [], credErrors = [];
  await Promise.all(Array.from({ length: guests }, async (_, g) => {
    const t = Date.now();
    try { creds[g] = await getCredentials({ region: C.region, identityPoolId: C.identityPoolId, cacheKey: `guest-${g}` }); credMs.push(Date.now() - t); }
    catch (e) { credErrors.push(e.message); }
  }));
  console.log(`guest logins: ${credMs.length}/${guests} ok (${stats(credMs)})${credErrors.length ? ' errors: ' + [...new Set(credErrors)].join('; ') : ''}`);

  const start = Date.now();
  const queue = [...jobs];
  await Promise.all(creds.filter(Boolean).map(async credentials => {
    for (let j; (j = queue.shift());) {
      const t = Date.now();
      try {
        const { url, headers } = await signS3({ method: 'PUT', bucket: C.bucket, region: C.region,
          key: `${C.originalPrefix}${j.id}.jpg`, credentials, headers: { 'content-type': 'image/jpeg' } });
        const r = await fetch(url, { method: 'PUT', headers, body: j.body });
        if (!r.ok) throw new Error(`S3 ${r.status}`);
        j.uploaded = Date.now(); j.uploadMs = j.uploaded - t;
      } catch (e) { j.error = e.message; }
    }
  }));
  const ok = jobs.filter(j => j.uploaded);
  const mb = ok.reduce((s, j) => s + j.body.length, 0) / 1048576;
  const secs = (Date.now() - start) / 1000;
  console.log(`uploads: ${ok.length}/${total} ok, ${mb.toFixed(0)} MB in ${secs.toFixed(1)}s (${(mb * 8 / secs).toFixed(0)} Mbit/s from this machine); per photo ${stats(ok.map(j => j.uploadMs))}`);
  const errs = jobs.filter(j => j.error).map(j => j.error);
  if (errs.length) console.log('upload errors:', [...new Set(errs)].join('; '));

  const deadline = Date.now() + 240e3;
  let list = [];
  while (Date.now() < deadline) {
    list = await manifest().catch(() => list);
    const seen = new Map(list.map(p => [p.key, p]));
    for (const j of ok) if (!j.listed && seen.has(`${C.photoPrefix}${j.id}.webp`)) j.listed = Date.now();
    if (ok.every(j => j.listed)) break;
    await sleep(1000);
  }
  const listed = ok.filter(j => j.listed);
  console.log(`in album: ${listed.length}/${ok.length}; upload finished -> visible: ${stats(listed.map(j => j.listed - j.uploaded))}`);
  const now = new Map(list.map(p => [p.key, p]));
  console.log(`thumbnails listed: ${listed.filter(j => now.get(`${C.photoPrefix}${j.id}.webp`)?.thumb).length}/${listed.length}`);
  console.log(`earlier photos still listed: ${before.filter(p => now.has(p.key)).length}/${before.length}; album total ${list.length}`);
  console.log(`started ${new Date(start).toISOString()}`);
}

async function clean() {
  const { S3Client, DeleteObjectCommand, ListObjectVersionsCommand } = await import('@aws-sdk/client-s3');
  const s3 = new S3Client({});
  const ids = JSON.parse(fs.readFileSync(IDS_FILE, 'utf8'));
  for (const id of ids) {
    for (const Key of [`${C.originalPrefix}${id}.jpg`, `${C.photoPrefix}${id}.webp`]) {
      await s3.send(new DeleteObjectCommand({ Bucket: C.bucket, Key })); // the Lambda removes the thumbnail
    }
    // Hidden originals are kept for weeks: purge this test photo's versions so they never mix with guests' files.
    const Prefix = `${C.originalPrefix}${id}.jpg`;
    const v = await s3.send(new ListObjectVersionsCommand({ Bucket: C.bucket, Prefix }));
    for (const { Key, VersionId } of [...(v.Versions || []), ...(v.DeleteMarkers || [])]) {
      if (Key === Prefix) await s3.send(new DeleteObjectCommand({ Bucket: C.bucket, Key, VersionId }));
    }
  }
  fs.renameSync(IDS_FILE, `${IDS_FILE}.cleaned`);
  console.log(`deleted ${ids.length} test photos`);
}

const [cmd, a, b] = process.argv.slice(2);
if (cmd === 'run') await run(Number(a || 50), Number(b || 25));
else if (cmd === 'clean') await clean();
else { console.error('usage: load-test.mjs run [photos] [guests] | clean'); process.exit(1); }
