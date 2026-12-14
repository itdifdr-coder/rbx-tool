/**
 * Minimal ZIP reader/writer for the .rbx container.
 *
 * The .rbx spec requires the STORE method (no compression), so this module
 * only handles stored entries. The writer reproduces the exact layout that
 * Roblox Studio produces (observed on real files):
 *   - local header: version 20, flags 0x0808 (data descriptor + UTF-8 names),
 *     DOS time/date 0, CRC and sizes 0, no extra field
 *   - data descriptor with signature PK\x07\x08 after each entry
 *   - central directory: version-made-by 0, same flags, no extras/comments
 * ZIP64 is supported when reading. Writing ZIP64 is not needed for archives
 * under 4 GiB and is rejected explicitly.
 */

export interface ZipEntry {
  name: string;
  data: Uint8Array;
}

export interface ReadZipOptions {
  /** Maximum number of entries accepted (ZIP-bomb guard). Default 100 000. */
  maxEntries?: number;
}

const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_EOCD = 0x06054b50;
const SIG_EOCD64 = 0x06064b50;
const SIG_EOCD64_LOCATOR = 0x07064b50;
const SIG_DESCRIPTOR = 0x08074b50;

const utf8 = new TextEncoder();
const utf8d = new TextDecoder('utf-8', { fatal: true });

let crcTable: Uint32Array | undefined;
export function crc32(data: Uint8Array): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[i] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) crc = crcTable[(crc ^ data[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

export class ZipError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ZipError';
  }
}

function view(b: Uint8Array): DataView {
  return new DataView(b.buffer, b.byteOffset, b.byteLength);
}

/** Read all entries of a ZIP archive that uses only the STORE method. */
export function readZip(bytes: Uint8Array, opts: ReadZipOptions = {}): ZipEntry[] {
  const maxEntries = opts.maxEntries ?? 100_000;
  const dv = view(bytes);
  if (bytes.length < 22) throw new ZipError('File is too small to be a ZIP archive');

  // Locate End Of Central Directory (comment may be up to 65535 bytes).
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 22 - 0xffff); i--) {
    if (dv.getUint32(i, true) === SIG_EOCD) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new ZipError('Not a ZIP archive (end of central directory not found)');

  let count = dv.getUint16(eocd + 10, true);
  let cdSize = dv.getUint32(eocd + 12, true);
  let cdOffset = dv.getUint32(eocd + 16, true);

  if (count === 0xffff || cdOffset === 0xffffffff || cdSize === 0xffffffff) {
    const loc = eocd - 20;
    if (loc < 0 || dv.getUint32(loc, true) !== SIG_EOCD64_LOCATOR) {
      throw new ZipError('ZIP64 locator missing');
    }
    const e64 = Number(dv.getBigUint64(loc + 8, true));
    if (dv.getUint32(e64, true) !== SIG_EOCD64) throw new ZipError('ZIP64 end record missing');
    count = Number(dv.getBigUint64(e64 + 32, true));
    cdSize = Number(dv.getBigUint64(e64 + 40, true));
    cdOffset = Number(dv.getBigUint64(e64 + 48, true));
  }
  if (count > maxEntries) throw new ZipError(`Too many entries: ${count} > ${maxEntries}`);
  if (cdOffset + cdSize > bytes.length) throw new ZipError('Central directory is out of bounds');

  const entries: ZipEntry[] = [];
  let p = cdOffset;
  for (let i = 0; i < count; i++) {
    if (dv.getUint32(p, true) !== SIG_CENTRAL) throw new ZipError(`Bad central directory entry #${i}`);
    const flags = dv.getUint16(p + 8, true);
    const method = dv.getUint16(p + 10, true);
    const crc = dv.getUint32(p + 16, true);
    let compSize = dv.getUint32(p + 20, true);
    let size = dv.getUint32(p + 24, true);
    const nameLen = dv.getUint16(p + 28, true);
    const extraLen = dv.getUint16(p + 30, true);
    const commentLen = dv.getUint16(p + 32, true);
    let localOffset = dv.getUint32(p + 42, true);
    const nameBytes = bytes.subarray(p + 46, p + 46 + nameLen);
    if (flags & 1) throw new ZipError('Encrypted ZIP entries are not supported');
    let name: string;
    try {
      name = utf8d.decode(nameBytes);
    } catch {
      throw new ZipError(`Entry #${i} has a name that is not valid UTF-8`);
    }

    // ZIP64 extended information
    let x = p + 46 + nameLen;
    const xEnd = x + extraLen;
    while (x + 4 <= xEnd) {
      const id = dv.getUint16(x, true);
      const len = dv.getUint16(x + 2, true);
      if (id === 0x0001) {
        let q = x + 4;
        if (size === 0xffffffff) { size = Number(dv.getBigUint64(q, true)); q += 8; }
        if (compSize === 0xffffffff) { compSize = Number(dv.getBigUint64(q, true)); q += 8; }
        if (localOffset === 0xffffffff) { localOffset = Number(dv.getBigUint64(q, true)); q += 8; }
      }
      x += 4 + len;
    }

    if (method !== 0) {
      throw new ZipError(`Entry "${name}" uses compression method ${method}; .rbx requires STORE (0)`);
    }
    if (compSize !== size) throw new ZipError(`Entry "${name}" has mismatching sizes`);
    if (dv.getUint32(localOffset, true) !== SIG_LOCAL) throw new ZipError(`Bad local header for "${name}"`);
    const lNameLen = dv.getUint16(localOffset + 26, true);
    const lExtraLen = dv.getUint16(localOffset + 28, true);
    const start = localOffset + 30 + lNameLen + lExtraLen;
    if (start + size > bytes.length) throw new ZipError(`Entry "${name}" is out of bounds`);
    const data = bytes.subarray(start, start + size);
    if (crc32(data) !== crc) throw new ZipError(`CRC mismatch for "${name}"`);
    entries.push({ name, data });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

/** Write entries as a stored ZIP, byte-compatible with Roblox Studio's output. */
export function writeZip(entries: ZipEntry[]): Uint8Array {
  const names = entries.map((e) => utf8.encode(e.name));
  let total = 22;
  for (let i = 0; i < entries.length; i++) {
    total += 30 + names[i].length + entries[i].data.length + 16; // local + data + descriptor
    total += 46 + names[i].length; // central
  }
  if (total > 0xffffffff || entries.length >= 0xffff) {
    throw new ZipError('Archives over 4 GiB or 65535 entries (ZIP64) are not supported when writing');
  }
  const out = new Uint8Array(total);
  const dv = view(out);
  const offsets: number[] = [];
  const crcs: number[] = [];
  let p = 0;
  for (let i = 0; i < entries.length; i++) {
    const { data } = entries[i];
    const name = names[i];
    const crc = crc32(data);
    offsets.push(p);
    crcs.push(crc);
    dv.setUint32(p, SIG_LOCAL, true);
    dv.setUint16(p + 4, 20, true);
    dv.setUint16(p + 6, 0x0808, true);
    // method, time, date, crc, sizes: all zero
    dv.setUint16(p + 26, name.length, true);
    out.set(name, p + 30);
    p += 30 + name.length;
    out.set(data, p);
    p += data.length;
    dv.setUint32(p, SIG_DESCRIPTOR, true);
    dv.setUint32(p + 4, crc, true);
    dv.setUint32(p + 8, data.length, true);
    dv.setUint32(p + 12, data.length, true);
    p += 16;
  }
  const cdStart = p;
  for (let i = 0; i < entries.length; i++) {
    const name = names[i];
    const size = entries[i].data.length;
    dv.setUint32(p, SIG_CENTRAL, true);
    dv.setUint16(p + 4, 0, true);
    dv.setUint16(p + 6, 20, true);
    dv.setUint16(p + 8, 0x0808, true);
    dv.setUint32(p + 16, crcs[i], true);
    dv.setUint32(p + 20, size, true);
    dv.setUint32(p + 24, size, true);
    dv.setUint16(p + 28, name.length, true);
    dv.setUint32(p + 42, offsets[i], true);
    out.set(name, p + 46);
    p += 46 + name.length;
  }
  dv.setUint32(p, SIG_EOCD, true);
  dv.setUint16(p + 8, entries.length, true);
  dv.setUint16(p + 10, entries.length, true);
  dv.setUint32(p + 12, p - cdStart, true);
  dv.setUint32(p + 16, cdStart, true);
  return out;
}
