#!/usr/bin/env node
/*
  Download guests' full-quality originals. After processing they exist only as old (noncurrent)
  versions in S3, kept for `original_backup_days`, so `aws s3 sync` cannot see them.
  Read-only on S3; safe to re-run (skips files already complete).

    AWS_PROFILE=wedding AWS_REGION=us-east-2 node download-originals.mjs <bucket> <folder> [--dry-run]
*/
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { S3Client, ListObjectVersionsCommand, GetObjectCommand } from '@aws-sdk/client-s3';

const [bucket, folder] = process.argv.slice(2).filter(a => !a.startsWith('--'));
const dryRun = process.argv.includes('--dry-run');
if (!bucket || !folder) { console.error('usage: node download-originals.mjs <bucket> <folder> [--dry-run]'); process.exit(1); }
const prefix = process.env.ORIGINAL_PREFIX || 'original/';
const s3 = new S3Client({});

const newest = new Map(); // key -> newest real version (delete markers are listed separately)
let KeyMarker, VersionIdMarker, more = true;
while (more) {
  const page = await s3.send(new ListObjectVersionsCommand({ Bucket: bucket, Prefix: prefix, KeyMarker, VersionIdMarker }));
  for (const v of page.Versions || []) {
    if (!newest.has(v.Key) || v.LastModified > newest.get(v.Key).LastModified) newest.set(v.Key, v);
  }
  ({ NextKeyMarker: KeyMarker, NextVersionIdMarker: VersionIdMarker } = page);
  more = page.IsTruncated;
}

const fileFor = v => path.join(folder, path.basename(v.Key));
const todo = [...newest.values()].filter(v => !(fs.existsSync(fileFor(v)) && fs.statSync(fileFor(v)).size === v.Size));
const mb = list => (list.reduce((s, v) => s + v.Size, 0) / 1048576).toFixed(0);
console.log(`${newest.size} originals (${mb([...newest.values()])} MB), ${todo.length} to download (${mb(todo)} MB)`);
if (dryRun) process.exit(0);

fs.mkdirSync(folder, { recursive: true });
let done = 0, failed = 0;
const queue = [...todo];
await Promise.all(Array.from({ length: 6 }, async () => {
  for (let v; (v = queue.shift());) {
    const file = fileFor(v);
    try {
      const o = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: v.Key, VersionId: v.VersionId }));
      await pipeline(o.Body, fs.createWriteStream(`${file}.part`));
      if (fs.statSync(`${file}.part`).size !== v.Size) throw new Error('incomplete');
      fs.renameSync(`${file}.part`, file);
      fs.utimesSync(file, v.LastModified, v.LastModified); // sort by upload time in Finder
      if (++done % 50 === 0) console.log(`  ${done}/${todo.length}`);
    } catch (e) { failed++; console.error(`  failed ${v.Key}: ${e.message}`); }
  }
}));
console.log(`downloaded ${done}${failed ? `, ${failed} failed (run again to retry)` : ''} -> ${folder}`);
process.exit(failed ? 1 : 0);
