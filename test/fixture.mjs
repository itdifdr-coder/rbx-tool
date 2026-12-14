// Builds small synthetic .rbx archives that mirror what Roblox Studio writes,
// so tests do not depend on anyone's real place file.
import { writeZip, getDigest, serializeManifest } from '../dist/index.js';

const enc = new TextEncoder();

function u32(n) {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n, true);
  return b;
}
function str(s) {
  const b = enc.encode(s);
  return concat([u32(b.length), b]);
}
function concat(parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
function referents(refs) {
  const n = refs.length;
  const out = new Uint8Array(4 * n);
  let prev = 0;
  refs.forEach((r, i) => {
    const d = r - prev; prev = r;
    const z = ((d << 1) ^ (d >> 31)) >>> 0;
    out[i] = z >>> 24; out[n + i] = (z >>> 16) & 255; out[2 * n + i] = (z >>> 8) & 255; out[3 * n + i] = z & 255;
  });
  return out;
}
function chunk(name, body) {
  const head = new Uint8Array(16);
  for (let i = 0; i < 4; i++) head[i] = i < name.length ? name.charCodeAt(i) : 0;
  new DataView(head.buffer).setUint32(8, body.length, true); // uncompressed
  return concat([head, body]);
}

/**
 * instances: [{ ref, className, name, parent (ref or -1), source? (string) }]
 * Scripts get Source as content references (type 130) unless inline=true.
 */
export function buildArchive(instances, { inline = false } = {}) {
  const digest = getDigest('blake3-128');
  const objects = new Map();
  const classes = [...new Set(instances.map((i) => i.className))];
  const chunks = [];
  classes.forEach((cn, id) => {
    const insts = instances.filter((i) => i.className === cn);
    chunks.push(chunk('INST', concat([u32(id), str(cn), new Uint8Array([0]), u32(insts.length), referents(insts.map((i) => i.ref))])));
  });
  classes.forEach((cn, id) => {
    const insts = instances.filter((i) => i.className === cn);
    chunks.push(chunk('PROP', concat([u32(id), str('Name'), new Uint8Array([1]), ...insts.map((i) => str(i.name))])));
    if (insts[0].source === undefined) return;
    if (inline) {
      chunks.push(chunk('PROP', concat([u32(id), str('Source'), new Uint8Array([1]), ...insts.map((i) => str(i.source))])));
      return;
    }
    const values = insts.map((i) => {
      const bytes = enc.encode(i.source);
      const d = digest(bytes);
      objects.set(d, bytes);
      const v = new Uint8Array(25);
      v[0] = 1;
      for (let k = 0; k < 16; k++) v[1 + k] = parseInt(d.slice(k * 2, k * 2 + 2), 16);
      new DataView(v.buffer).setBigUint64(17, BigInt(bytes.length), true);
      return concat([u32(25), v]);
    });
    const trailer = new Uint8Array(1 + 4 * insts.length);
    trailer[0] = 1;
    chunks.push(chunk('PROP', concat([u32(id), str('Source'), new Uint8Array([130]), ...values, trailer])));
  });
  chunks.push(chunk('PRNT', concat([new Uint8Array([0]), u32(instances.length), referents(instances.map((i) => i.ref)), referents(instances.map((i) => i.parent))])));
  chunks.push(chunk('END\0', enc.encode('</roblox>')));

  const header = new Uint8Array(32);
  header.set([0x3c, 0x72, 0x6f, 0x62, 0x6c, 0x6f, 0x78, 0x21, 0x89, 0xff, 0x0d, 0x0a, 0x1a, 0x0a]);
  new DataView(header.buffer).setUint32(16, classes.length, true);
  new DataView(header.buffer).setUint32(20, instances.length, true);
  const place = concat([header, ...chunks]);
  const placeDigest = digest(place);

  const scriptDigests = [...objects.keys()].sort();
  const manifest = {
    header: { kind: 'header', version: 1, digestAlgorithm: 'blake3-128' },
    package: { kind: 'package', type: 'place', place: 'Place.rbxl' },
    contents: [
      { kind: 'content', path: 'Place.rbxl', objectDigest: placeDigest },
      ...scriptDigests.map((d) => ({ kind: 'content', objectDigest: d })),
    ],
  };
  return writeZip([
    { name: 'manifest.jsonl', data: enc.encode(serializeManifest(manifest)) },
    { name: `objects/${placeDigest}`, data: place },
    ...scriptDigests.map((d) => ({ name: `objects/${d}`, data: objects.get(d) })),
  ]);
}

export const SAMPLE = [
  { ref: 0, className: 'ServerScriptService', name: 'ServerScriptService', parent: -1 },
  { ref: 1, className: 'ReplicatedStorage', name: 'ReplicatedStorage', parent: -1 },
  { ref: 2, className: 'Script', name: 'Main', parent: 0, source: 'print("hello")\n' },
  { ref: 3, className: 'ModuleScript', name: 'Config', parent: 1, source: 'return { speed = 16 }\n' },
  { ref: 4, className: 'ModuleScript', name: 'Util', parent: 3, source: 'return {}\n' },
  { ref: 5, className: 'LocalScript', name: 'What?', parent: 1, source: 'return {}\n' },
];
