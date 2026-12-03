// Many invocations finish at once: every one must succeed and the list must end up complete.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { S3Client } from '@aws-sdk/client-s3';

process.env.AWS_REGION ||= 'us-east-2';
const objects = new Map(); // key -> { body, etag, LastModified }
let version = 0, conflicts = 0, writes = 0;
const wait = () => new Promise(r => setTimeout(r, 5 + Math.random() * 40));
const httpError = (name, code) => Object.assign(new Error(name), { name, $metadata: { httpStatusCode: code } });
const store = (key, body) => objects.set(key, { body, etag: `"${++version}"`, LastModified: new Date(1.8e12 + version * 1000) });

S3Client.prototype.send = async function (cmd) { // in-memory S3 with conditional writes and latency
  const { Key, Body, IfMatch, IfNoneMatch } = cmd.input;
  await wait();
  const cur = objects.get(Key);
  let result;
  switch (cmd.constructor.name) {
    case 'GetObjectCommand':
      if (!cur) throw httpError('NoSuchKey', 404);
      result = { ETag: cur.etag, Body: { transformToString: async () => cur.body } };
      break;
    case 'ListObjectsV2Command':
      result = { Contents: [...objects].map(([k, o]) => ({ Key: k, LastModified: o.LastModified })) };
      break;
    case 'PutObjectCommand':
      if ((IfMatch && cur?.etag !== IfMatch) || (IfNoneMatch && cur)) { conflicts++; throw httpError('PreconditionFailed', 412); }
      store(Key, Body); writes++;
      result = {};
      break;
    default: throw new Error(`unexpected ${cmd.constructor.name}`);
  }
  await wait();
  return result;
};

test('150 simultaneous photos all end up in the manifest', async () => {
  const { rebuildManifest } = await import('../index.mjs');
  const log = console.log;
  console.log = () => {};
  try {
    await Promise.all(Array.from({ length: 150 }, async (_, i) => {
      await new Promise(r => setTimeout(r, Math.random() * 1500));
      store(`gallery/p${i}.webp`, 'x');
      await rebuildManifest('b'); // throws if it runs out of attempts
      assert.ok(JSON.parse(objects.get('gallery/index.json').body).photos.some(p => p.key === `gallery/p${i}.webp`));
    }));
  } finally { console.log = log; }
  assert.equal(JSON.parse(objects.get('gallery/index.json').body).count, 150);
  console.log(`writes ${writes}, collisions ${conflicts}`);
});
