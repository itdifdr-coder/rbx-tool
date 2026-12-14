/**
 * Reader (and targeted patcher) for the Roblox binary place/model format
 * (.rbxl/.rbxm) as embedded in .rbx archives.
 *
 * Only what this tool needs is decoded: class names, instance referents,
 * the `Name` and `Source` properties, and the parent tree. Every chunk that
 * is not modified is written back byte-for-byte.
 *
 * In .rbx archives, Studio stores script source outside the place:
 * `Source` uses property type 130, and each value is
 *   u32 length (25) | u8 kind (1) | 16-byte digest | u64 LE byte size
 * pointing at `objects/<hex digest>`. Older/inline places use type 1
 * (a plain string), which is also supported.
 */
import { decompress as zstdDecompressJs } from 'fzstd';

export const TYPE_STRING = 0x01;
export const TYPE_CONTENT_REF = 0x82; // 130

const MAGIC = [0x3c, 0x72, 0x6f, 0x62, 0x6c, 0x6f, 0x78, 0x21, 0x89, 0xff, 0x0d, 0x0a, 0x1a, 0x0a];

export interface Codecs {
  zstdDecompress(data: Uint8Array, size: number): Uint8Array;
  /** When absent, modified chunks are written uncompressed (valid per format). */
  zstdCompress?(data: Uint8Array): Uint8Array;
}

export const defaultCodecs: Codecs = {
  zstdDecompress: (data) => zstdDecompressJs(data),
};

export interface Chunk {
  name: string;
  /** Raw chunk bytes including the 16-byte header, as found in the file. */
  raw: Uint8Array;
  /** Lazily decompressed body. */
  body(): Uint8Array;
  /** Set when the chunk was patched; replaces `raw` on write. */
  replacement?: Uint8Array;
}

export type SourceRef =
  | { kind: 'ref'; digest: string; size: number; rawKind: number }
  | { kind: 'inline'; text: Uint8Array };

export interface ScriptInstance {
  referent: number;
  className: string;
  name: string;
  /** Names from the root service to this script, e.g. ["ServerScriptService","Main"]. */
  path: string[];
  source: SourceRef;
}

export interface PlaceInfo {
  chunks: Chunk[];
  header: Uint8Array;
  scripts: ScriptInstance[];
}

export class RbxlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RbxlError';
  }
}

const dec = new TextDecoder();

function dv(b: Uint8Array): DataView {
  return new DataView(b.buffer, b.byteOffset, b.byteLength);
}

function lz4Decompress(src: Uint8Array, size: number): Uint8Array {
  const out = new Uint8Array(size);
  let i = 0;
  let o = 0;
  while (i < src.length) {
    const token = src[i++];
    let lit = token >> 4;
    if (lit === 15) {
      let b: number;
      do { b = src[i++]; lit += b; } while (b === 255);
    }
    out.set(src.subarray(i, i + lit), o);
    i += lit;
    o += lit;
    if (i >= src.length) break;
    const offset = src[i] | (src[i + 1] << 8);
    i += 2;
    let len = token & 15;
    if (len === 15) {
      let b: number;
      do { b = src[i++]; len += b; } while (b === 255);
    }
    len += 4;
    for (let k = 0; k < len; k++, o++) out[o] = out[o - offset];
  }
  return out;
}

function readChunks(bytes: Uint8Array, codecs: Codecs): { header: Uint8Array; chunks: Chunk[] } {
  for (let i = 0; i < MAGIC.length; i++) {
    if (bytes[i] !== MAGIC[i]) throw new RbxlError('Not a binary Roblox place/model (bad magic)');
  }
  const d = dv(bytes);
  const chunks: Chunk[] = [];
  let off = 32;
  while (off + 16 <= bytes.length) {
    const name = dec.decode(bytes.subarray(off, off + 4)).replace(/\0+$/, '');
    const comp = d.getUint32(off + 4, true);
    const size = d.getUint32(off + 8, true);
    const len = comp || size;
    if (off + 16 + len > bytes.length) throw new RbxlError(`Chunk ${name} is out of bounds`);
    const raw = bytes.subarray(off, off + 16 + len);
    let cached: Uint8Array | undefined;
    chunks.push({
      name,
      raw,
      body() {
        if (cached) return cached;
        const data = raw.subarray(16);
        if (!comp) cached = data;
        else if (data[0] === 0x28 && data[1] === 0xb5 && data[2] === 0x2f && data[3] === 0xfd) {
          cached = codecs.zstdDecompress(data, size);
        } else cached = lz4Decompress(data, size);
        if (cached.length !== size) throw new RbxlError(`Chunk ${name} decompressed to wrong size`);
        return cached;
      },
    });
    off += 16 + len;
    if (name === 'END') break;
  }
  return { header: bytes.subarray(0, 32), chunks };
}

function readString(b: Uint8Array, d: DataView, o: number): [Uint8Array, number] {
  const len = d.getUint32(o, true);
  return [b.subarray(o + 4, o + 4 + len), o + 4 + len];
}

/** Interleaved, zig-zag, delta-encoded int32 referents. */
function readReferents(b: Uint8Array, o: number, n: number): number[] {
  const out: number[] = new Array(n);
  let acc = 0;
  for (let i = 0; i < n; i++) {
    const v = ((b[o + i] << 24) | (b[o + n + i] << 16) | (b[o + 2 * n + i] << 8) | b[o + 3 * n + i]) >>> 0;
    acc += (v >>> 1) ^ -(v & 1);
    out[i] = acc;
  }
  return out;
}

interface PropChunkInfo {
  chunkIndex: number;
  classId: number;
  valuesOffset: number;
  type: number;
}

interface ParsedPlace {
  header: Uint8Array;
  chunks: Chunk[];
  classOf: Map<number, string>;
  referentsOf: Map<number, number[]>;
  sourceChunks: PropChunkInfo[];
  names: Map<number, string>;
  sources: Map<number, SourceRef>;
  parent: Map<number, number>;
}

function parse(bytes: Uint8Array, codecs: Codecs): ParsedPlace {
  const { header, chunks } = readChunks(bytes, codecs);
  const classOf = new Map<number, string>();
  const referentsOf = new Map<number, number[]>();
  const names = new Map<number, string>();
  const sources = new Map<number, SourceRef>();
  const parent = new Map<number, number>();
  const sourceChunks: PropChunkInfo[] = [];

  chunks.forEach((c) => {
    if (c.name !== 'INST') return;
    const b = c.body();
    const d = dv(b);
    const id = d.getUint32(0, true);
    const [cn, o] = readString(b, d, 4);
    const n = d.getUint32(o + 1, true);
    const className = dec.decode(cn);
    const refs = readReferents(b, o + 5, n);
    classOf.set(id, className);
    referentsOf.set(id, refs);
  });

  chunks.forEach((c, chunkIndex) => {
    if (c.name !== 'PROP') return;
    const b = c.body();
    const d = dv(b);
    const classId = d.getUint32(0, true);
    const [pn, o0] = readString(b, d, 4);
    const prop = dec.decode(pn);
    if (prop !== 'Name' && prop !== 'Source') return;
    const type = b[o0];
    const refs = referentsOf.get(classId) ?? [];
    let o = o0 + 1;
    if (prop === 'Name') {
      if (type !== TYPE_STRING) return;
      for (const r of refs) {
        const [s, no] = readString(b, d, o);
        names.set(r, dec.decode(s));
        o = no;
      }
      return;
    }
    if (type !== TYPE_STRING && type !== TYPE_CONTENT_REF) {
      throw new RbxlError(`Unsupported Source property type ${type} on ${classOf.get(classId)}`);
    }
    sourceChunks.push({ chunkIndex, classId, valuesOffset: o, type });
    for (const r of refs) {
      const [v, no] = readString(b, d, o);
      o = no;
      if (type === TYPE_STRING) sources.set(r, { kind: 'inline', text: v });
      else {
        if (v.length !== 25) throw new RbxlError(`Unexpected Source reference length ${v.length}`);
        let digest = '';
        for (let i = 1; i < 17; i++) digest += v[i].toString(16).padStart(2, '0');
        const size = Number(dv(v).getBigUint64(17, true));
        sources.set(r, { kind: 'ref', digest, size, rawKind: v[0] });
      }
    }
  });

  const prnt = chunks.find((c) => c.name === 'PRNT');
  if (prnt) {
    const b = prnt.body();
    const n = dv(b).getUint32(1, true);
    const child = readReferents(b, 5, n);
    const par = readReferents(b, 5 + 4 * n, n);
    for (let i = 0; i < n; i++) parent.set(child[i], par[i]);
  }

  return { header, chunks, classOf, referentsOf, sourceChunks, names, sources, parent };
}

export function readPlace(bytes: Uint8Array, codecs: Codecs = defaultCodecs): PlaceInfo {
  const p = parse(bytes, codecs);
  const instClass = new Map<number, string>();
  for (const [id, refs] of p.referentsOf) for (const r of refs) instClass.set(r, p.classOf.get(id)!);
  const pathOf = (r: number): string[] => {
    const out: string[] = [];
    const guard = new Set<number>();
    let cur: number | undefined = r;
    while (cur !== undefined && cur !== -1 && instClass.has(cur) && !guard.has(cur)) {
      guard.add(cur);
      out.unshift(p.names.get(cur) ?? instClass.get(cur)!);
      cur = p.parent.get(cur);
    }
    return out;
  };
  const scripts: ScriptInstance[] = [];
  for (const [r, source] of p.sources) {
    scripts.push({
      referent: r,
      className: instClass.get(r) ?? 'Unknown',
      name: p.names.get(r) ?? instClass.get(r) ?? 'Unnamed',
      path: pathOf(r),
      source,
    });
  }
  scripts.sort((a, b) => (a.path.join('/') < b.path.join('/') ? -1 : a.path.join('/') > b.path.join('/') ? 1 : a.referent - b.referent));
  return { chunks: p.chunks, header: p.header, scripts };
}

/**
 * Return a new place with the given scripts' Source values replaced.
 * Only the affected PROP chunks are re-encoded; all other bytes are kept.
 */
export function patchSources(
  bytes: Uint8Array,
  updates: Map<number, SourceRef>,
  codecs: Codecs = defaultCodecs,
): Uint8Array {
  if (updates.size === 0) return bytes;
  const p = parse(bytes, codecs);
  const replaced = new Map<number, Uint8Array>();
  const pending = new Set(updates.keys());

  for (const sc of p.sourceChunks) {
    const refs = p.referentsOf.get(sc.classId) ?? [];
    if (!refs.some((r) => updates.has(r))) continue;
    const chunk = p.chunks[sc.chunkIndex];
    const b = chunk.body();
    const d = dv(b);
    const parts: Uint8Array[] = [b.subarray(0, sc.valuesOffset)];
    let o = sc.valuesOffset;
    for (const r of refs) {
      const [old, no] = readString(b, d, o);
      const upd = updates.get(r);
      let value = old;
      if (upd) {
        pending.delete(r);
        value = encodeSource(upd, sc.type);
      }
      const len = new Uint8Array(4);
      dv(len).setUint32(0, value.length, true);
      parts.push(len, value);
      o = no;
    }
    parts.push(b.subarray(o)); // trailing per-chunk data, kept verbatim
    const body = concat(parts);
    replaced.set(sc.chunkIndex, encodeChunk('PROP', body, codecs));
  }
  if (pending.size) throw new RbxlError(`No Source property found for referent(s) ${[...pending].join(', ')}`);

  const out = [p.header, ...p.chunks.map((c, i) => replaced.get(i) ?? c.raw)];
  const endIdx = bytes.length - sumLen([p.header, ...p.chunks.map((c) => c.raw)]);
  if (endIdx > 0) out.push(bytes.subarray(bytes.length - endIdx));
  return concat(out);
}

function encodeSource(src: SourceRef, type: number): Uint8Array {
  if (type === TYPE_STRING) {
    if (src.kind !== 'inline') throw new RbxlError('Cannot store a content reference in an inline Source chunk');
    return src.text;
  }
  if (src.kind !== 'ref') throw new RbxlError('Cannot store inline text in a content-reference Source chunk');
  const v = new Uint8Array(25);
  v[0] = src.rawKind;
  for (let i = 0; i < 16; i++) v[1 + i] = parseInt(src.digest.slice(i * 2, i * 2 + 2), 16);
  dv(v).setBigUint64(17, BigInt(src.size), true);
  return v;
}

function encodeChunk(name: string, body: Uint8Array, codecs: Codecs): Uint8Array {
  const data = codecs.zstdCompress ? codecs.zstdCompress(body) : body;
  const out = new Uint8Array(16 + data.length);
  const d = dv(out);
  for (let i = 0; i < 4; i++) out[i] = i < name.length ? name.charCodeAt(i) : 0;
  d.setUint32(4, codecs.zstdCompress ? data.length : 0, true);
  d.setUint32(8, body.length, true);
  out.set(data, 16);
  return out;
}

function sumLen(parts: Uint8Array[]): number {
  return parts.reduce((n, p) => n + p.length, 0);
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(sumLen(parts));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}
