import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  openArchive, rebuildArchive, diffArchives, unifiedDiff, getDigest, readZip, writeZip,
  parseManifest, sanitizeName, assignFileNames, ArchiveError, ManifestError,
} from '../dist/index.js';
import { unpackToDir, packDir } from '../dist/node.js';
import { buildArchive, SAMPLE } from './fixture.mjs';

const enc = new TextEncoder();
const dec = new TextDecoder();

test('blake3-128 matches the reference vector', () => {
  // BLAKE3("") = af1349b9f5f9a1a6a0404dea36dcc949...
  assert.equal(getDigest('blake3-128')(new Uint8Array()), 'af1349b9f5f9a1a6a0404dea36dcc949');
});

test('zip round trip is stable and readable', () => {
  const entries = [{ name: 'a.txt', data: enc.encode('hi') }, { name: 'objects/x', data: new Uint8Array([1, 2, 3]) }];
  const zip = writeZip(entries);
  const back = readZip(zip);
  assert.deepEqual(back.map((e) => e.name), ['a.txt', 'objects/x']);
  assert.deepEqual([...back[1].data], [1, 2, 3]);
  assert.deepEqual(writeZip(back), zip);
});

test('opens an archive and names scripts from the instance tree', () => {
  const a = openArchive(buildArchive(SAMPLE));
  assert.deepEqual(a.scripts.map((s) => s.file), [
    'ReplicatedStorage/Config.luau',
    'ReplicatedStorage/Config/Util.luau',
    'ReplicatedStorage/What_.client.luau',
    'ServerScriptService/Main.server.luau',
  ]);
  assert.equal(dec.decode(a.scripts.find((s) => s.className === 'Script').source), 'print("hello")\n');
});

test('identical sources share one object (dedup)', () => {
  const a = openArchive(buildArchive(SAMPLE));
  const util = a.scripts.find((s) => s.instancePath.at(-1) === 'Util');
  const what = a.scripts.find((s) => s.instancePath.at(-1) === 'What?');
  assert.equal(util.digest, what.digest);
  assert.equal(a.objects.size, 4); // place + 3 distinct sources
});

test('rebuild without edits is byte-identical', () => {
  const bytes = buildArchive(SAMPLE);
  assert.deepEqual(rebuildArchive(openArchive(bytes)), bytes);
});

test('editing a script updates digests, place and manifest', () => {
  const base = openArchive(buildArchive(SAMPLE));
  const main = base.scripts.find((s) => s.instancePath.at(-1) === 'Main');
  const out = rebuildArchive(base, new Map([[main.referent, enc.encode('print("bye")\n')]]));
  const b = openArchive(out); // verifies every digest
  assert.equal(dec.decode(b.scripts.find((s) => s.instancePath.at(-1) === 'Main').source), 'print("bye")\n');
  assert.equal(b.objects.size, 4);
  assert.ok(!b.objects.has(main.digest), 'old object removed');
  const lines = dec.decode(readZip(out)[0].data).trimEnd().split('\n').map(JSON.parse);
  const pathless = lines.slice(3).map((r) => r.objectDigest);
  assert.deepEqual(pathless, [...pathless].sort(), 'pathless records sorted by digest');
});

test('editing one of two deduplicated scripts keeps the shared object', () => {
  const base = openArchive(buildArchive(SAMPLE));
  const util = base.scripts.find((s) => s.instancePath.at(-1) === 'Util');
  const b = openArchive(rebuildArchive(base, new Map([[util.referent, enc.encode('return 1\n')]])));
  assert.equal(b.objects.size, 5);
  assert.ok(b.objects.has(util.digest));
});

test('inline Source (type 1) places are supported', () => {
  const base = openArchive(buildArchive(SAMPLE, { inline: true }));
  const main = base.scripts.find((s) => s.instancePath.at(-1) === 'Main');
  assert.equal(main.digest, undefined);
  const b = openArchive(rebuildArchive(base, new Map([[main.referent, enc.encode('x()\n')]])));
  assert.equal(dec.decode(b.scripts.find((s) => s.instancePath.at(-1) === 'Main').source), 'x()\n');
});

test('diff reports added, removed and modified scripts', () => {
  const a = openArchive(buildArchive(SAMPLE));
  const changed = SAMPLE.filter((i) => i.name !== 'Main').map((i) => (i.name === 'Config' ? { ...i, source: 'return { speed = 20 }\n' } : i));
  changed.push({ ref: 9, className: 'Script', name: 'New', parent: 0, source: 'a\nb\n' });
  const d = diffArchives(a, openArchive(buildArchive(changed)));
  assert.deepEqual(d.changes.map((c) => `${c.status} ${c.path} +${c.linesAdded} -${c.linesRemoved}`), [
    'modified ReplicatedStorage/Config +1 -1',
    'removed ServerScriptService/Main +0 -1',
    'added ServerScriptService/New +2 -0',
  ]);
  assert.equal(d.unchanged, 2);
});

test('unifiedDiff output', () => {
  assert.equal(unifiedDiff('a\nb\nc\n', 'a\nB\nc\n', 'x', 'y'), '--- x\n+++ y\n@@ -1,3 +1,3 @@\n a\n-b\n+B\n c\n');
  assert.equal(unifiedDiff('', 'new\n', '/dev/null', 'b'), '--- /dev/null\n+++ b\n@@ -0,0 +1,1 @@\n+new\n');
  assert.equal(unifiedDiff('same\n', 'same\n', 'a', 'b'), '');
});

test('rejects tampered objects', () => {
  const entries = readZip(buildArchive(SAMPLE));
  const obj = entries.find((e) => e.name.startsWith('objects/') && e.data.length < 40);
  obj.data = enc.encode('return "evil"\n');
  assert.throws(() => openArchive(writeZip(entries)), ArchiveError);
});

test('manifest validation', () => {
  assert.throws(() => parseManifest('{"kind":"package","type":"place"}\n'), ManifestError);
  assert.throws(() => parseManifest('{"kind":"header","version":1,"digestAlgorithm":"blake3-128"}\n{"kind":"package","type":"place"}\n{"kind":"content","path":"../x","objectDigest":"a"}\n'), ManifestError);
  assert.throws(() => parseManifest('{"kind":"header","version":2,"digestAlgorithm":"blake3-128"}\n{"kind":"package","type":"place"}\n'), /Unsupported archive version/);
});

test('file names are safe and unique', () => {
  assert.equal(sanitizeName('a/b:c'), 'a_b_c');
  assert.equal(sanitizeName('CON'), 'CON_');
  assert.equal(sanitizeName('dots...'), 'dots___');
  assert.deepEqual(assignFileNames([
    { path: ['S', 'Main'], className: 'Script' },
    { path: ['S', 'main'], className: 'Script' },
    { path: ['S', 'Main'], className: 'Script' },
  ]), ['S/Main.server.luau', 'S/main (2).server.luau', 'S/Main (3).server.luau']);
});

test('unpack and pack through the filesystem', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rbx-test-'));
  const src = join(dir, 'in.rbx');
  const bytes = buildArchive(SAMPLE);
  await writeFile(src, bytes);
  await unpackToDir(src, join(dir, 'out'));
  assert.ok(existsSync(join(dir, 'out', 'ServerScriptService', 'Main.server.luau')));
  await assert.rejects(unpackToDir(src, join(dir, 'out')), /not empty/);

  let r = await packDir(join(dir, 'out'));
  assert.deepEqual(r.bytes, bytes);
  assert.deepEqual(r.changed, []);

  await writeFile(join(dir, 'out', 'ServerScriptService', 'Main.server.luau'), 'print("edited")\n');
  await writeFile(join(dir, 'out', 'ServerScriptService', 'Extra.server.luau'), 'x\n');
  r = await packDir(join(dir, 'out'));
  assert.deepEqual(r.changed, ['ServerScriptService/Main.server.luau']);
  assert.deepEqual(r.ignored, ['ServerScriptService/Extra.server.luau']);
  const d = diffArchives(openArchive(bytes), openArchive(r.bytes));
  assert.deepEqual(d.changes.map((c) => c.path), ['ServerScriptService/Main']);
});

// Optional: run against real Studio files with RBX_SAMPLES=<folder with .rbx files>
const samples = process.env.RBX_SAMPLES;
test('real Studio archives round-trip byte-for-byte', { skip: !samples && 'set RBX_SAMPLES to run' }, async () => {
  const files = (await readdir(samples)).filter((f) => f.endsWith('.rbx'));
  assert.ok(files.length, 'no .rbx files in RBX_SAMPLES');
  for (const f of files) {
    const bytes = new Uint8Array(await readFile(join(samples, f)));
    const a = openArchive(bytes);
    assert.ok(a.scripts.length > 0, `${f}: no scripts found`);
    assert.deepEqual(rebuildArchive(a), bytes, `${f}: rebuild differs`);
  }
});
