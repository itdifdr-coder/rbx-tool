/**
 * Node.js helpers: unpack an .rbx to a folder and pack it back.
 */
import { mkdir, readFile, readdir, writeFile, stat } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
import zlib from 'node:zlib';
import { openArchive, rebuildArchive, ArchiveError, type RbxArchive } from './archive.js';
import { defaultCodecs, type Codecs } from './rbxl.js';

type ZlibWithZstd = typeof zlib & {
  zstdCompressSync?: (b: Uint8Array) => Buffer;
  zstdDecompressSync?: (b: Uint8Array) => Buffer;
};
const z = zlib as ZlibWithZstd;

/** Uses Node's built-in zstd when available (Node >= 22.15 / 23.8). */
export const nodeCodecs: Codecs = {
  zstdDecompress: z.zstdDecompressSync
    ? (data) => new Uint8Array(z.zstdDecompressSync!(data))
    : defaultCodecs.zstdDecompress,
  zstdCompress: z.zstdCompressSync ? (data) => new Uint8Array(z.zstdCompressSync!(data)) : undefined,
};

export const META_DIR = '.rbx';
export const META_FILE = 'scripts.json';
export const BASE_FILE = 'base.rbx';

export interface UnpackMeta {
  tool: 'rbx-tool';
  formatVersion: 1;
  base: string;
  scripts: { file: string; referent: number; className: string; instancePath: string[]; digest?: string }[];
}

export async function loadArchive(path: string): Promise<RbxArchive> {
  const bytes = new Uint8Array(await readFile(path));
  return openArchive(bytes, { codecs: nodeCodecs });
}

export interface UnpackResult {
  archive: RbxArchive;
  files: string[];
}

export async function unpackToDir(rbxPath: string, outDir: string, opts: { force?: boolean } = {}): Promise<UnpackResult> {
  const archive = await loadArchive(rbxPath);
  if (!archive.place) throw new ArchiveError('This archive has no place (package.place); nothing to unpack');
  if (!opts.force && (await exists(outDir)) && (await readdir(outDir)).length) {
    throw new ArchiveError(`Output folder is not empty: ${outDir} (use --force to overwrite)`);
  }
  await mkdir(join(outDir, META_DIR), { recursive: true });
  for (const s of archive.scripts) {
    const target = join(outDir, ...s.file.split('/'));
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, s.source);
  }
  const meta: UnpackMeta = {
    tool: 'rbx-tool',
    formatVersion: 1,
    base: BASE_FILE,
    scripts: archive.scripts.map((s) => ({ file: s.file, referent: s.referent, className: s.className, instancePath: s.instancePath, digest: s.digest })),
  };
  await writeFile(join(outDir, META_DIR, BASE_FILE), archive.bytes);
  await writeFile(join(outDir, META_DIR, META_FILE), JSON.stringify(meta, null, 2) + '\n');
  return { archive, files: archive.scripts.map((s) => s.file) };
}

export interface PackResult {
  bytes: Uint8Array;
  changed: string[];
  ignored: string[];
}

export async function packDir(dir: string): Promise<PackResult> {
  const metaPath = join(dir, META_DIR, META_FILE);
  if (!(await exists(metaPath))) {
    throw new ArchiveError(`${metaPath} not found. Pack works on folders created by "rbx unpack".`);
  }
  const meta = JSON.parse(await readFile(metaPath, 'utf8')) as UnpackMeta;
  if (meta.tool !== 'rbx-tool' || meta.formatVersion !== 1) throw new ArchiveError('Unsupported .rbx/scripts.json');
  const base = await loadArchive(join(dir, META_DIR, meta.base));
  const byRef = new Map(base.scripts.map((s) => [s.referent, s]));
  const edits = new Map<number, Uint8Array>();
  const changed: string[] = [];
  const known = new Set<string>();
  for (const entry of meta.scripts) {
    known.add(entry.file.toLowerCase());
    const s = byRef.get(entry.referent);
    if (!s) throw new ArchiveError(`Script ${entry.file} is not in the base archive`);
    const filePath = join(dir, ...entry.file.split('/'));
    if (!(await exists(filePath))) {
      throw new ArchiveError(`Missing file ${entry.file}. Deleting scripts is not supported yet; restore the file.`);
    }
    const text = new Uint8Array(await readFile(filePath));
    if (!equal(text, s.source)) {
      edits.set(entry.referent, text);
      changed.push(entry.file);
    }
  }
  const ignored = (await listFiles(dir)).filter((f) => /\.luau$/i.test(f) && !known.has(f.toLowerCase()));
  const bytes = rebuildArchive(base, edits, nodeCodecs);
  return { bytes, changed, ignored };
}

async function exists(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

async function listFiles(root: string): Promise<string[]> {
  const out: string[] = [];
  async function walk(d: string): Promise<void> {
    for (const e of await readdir(d, { withFileTypes: true })) {
      if (e.name === META_DIR && d === root) continue;
      const p = join(d, e.name);
      if (e.isDirectory()) await walk(p);
      else out.push(relative(root, p).split(sep).join('/'));
    }
  }
  await walk(root);
  return out;
}

function equal(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
