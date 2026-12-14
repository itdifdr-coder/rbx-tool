import { readZip, writeZip, type ReadZipOptions, type ZipEntry } from './zip.js';
import { parseManifest, serializeManifest, type ContentRecord, type Manifest } from './manifest.js';
import { getDigest, type DigestFn } from './digest.js';
import { readPlace, patchSources, defaultCodecs, type Codecs, type PlaceInfo, type SourceRef } from './rbxl.js';

export interface ScriptFile {
  /** Instance path from the service, e.g. ["ServerScriptService", "Main"]. */
  instancePath: string[];
  className: string;
  /** Referent inside Place.rbxl; stable for a given archive. */
  referent: number;
  /** Relative file path used by `unpack`, e.g. "ServerScriptService/Main.server.luau". */
  file: string;
  /** Object digest, or undefined when the source is stored inline in the place. */
  digest?: string;
  source: Uint8Array;
}

export interface RbxArchive {
  bytes: Uint8Array;
  manifest: Manifest;
  digest: DigestFn;
  /** Every object in objects/, keyed by digest. */
  objects: Map<string, Uint8Array>;
  /** The content record of the serialized place, if this is a place package. */
  placeRecord?: ContentRecord;
  place?: PlaceInfo;
  scripts: ScriptFile[];
  warnings: string[];
}

export interface OpenOptions extends ReadZipOptions {
  codecs?: Codecs;
  /** Skip digest verification (faster, not recommended). */
  skipVerify?: boolean;
}

export class ArchiveError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ArchiveError';
  }
}

const textDecoder = new TextDecoder();

export function openArchive(bytes: Uint8Array, opts: OpenOptions = {}): RbxArchive {
  const codecs = opts.codecs ?? defaultCodecs;
  const entries = readZip(bytes, opts);
  const names = new Set<string>();
  let manifestBytes: Uint8Array | undefined;
  const objects = new Map<string, Uint8Array>();
  const warnings: string[] = [];
  for (const e of entries) {
    if (names.has(e.name)) throw new ArchiveError(`Duplicate ZIP entry: ${e.name}`);
    names.add(e.name);
    if (e.name === 'manifest.jsonl') manifestBytes = e.data;
    else if (e.name.startsWith('objects/') && e.name.length > 8 && !e.name.slice(8).includes('/')) {
      objects.set(e.name.slice(8), e.data);
    } else if (!e.name.endsWith('/')) warnings.push(`Unknown entry ignored: ${e.name}`);
  }
  if (!manifestBytes) throw new ArchiveError('manifest.jsonl not found at the archive root');
  const manifest = parseManifest(textDecoder.decode(manifestBytes));
  const digest = getDigest(manifest.header.digestAlgorithm);

  const referenced = new Set<string>();
  for (const r of manifest.contents) {
    if (r.objectDigest === undefined) continue;
    const obj = objects.get(r.objectDigest);
    if (!obj) throw new ArchiveError(`Missing object ${r.objectDigest}${r.path ? ` (${r.path})` : ''}`);
    referenced.add(r.objectDigest);
  }
  if (!opts.skipVerify) {
    for (const [d, data] of objects) {
      const actual = digest(data);
      if (actual !== d) throw new ArchiveError(`Digest mismatch for objects/${d}: content hashes to ${actual}`);
    }
  }
  for (const d of objects.keys()) if (!referenced.has(d)) warnings.push(`Object not referenced by manifest: ${d}`);

  const placePath = typeof manifest.package.place === 'string' ? manifest.package.place : undefined;
  const placeRecord = placePath ? manifest.contents.find((r) => r.path === placePath) : undefined;
  let place: PlaceInfo | undefined;
  const scripts: ScriptFile[] = [];
  if (placeRecord?.objectDigest) {
    place = readPlace(objects.get(placeRecord.objectDigest)!, codecs);
    const files = assignFileNames(place.scripts.map((s) => ({ path: s.path, className: s.className })));
    place.scripts.forEach((s, i) => {
      let source: Uint8Array;
      let d: string | undefined;
      if (s.source.kind === 'ref') {
        d = s.source.digest;
        const obj = objects.get(d);
        if (!obj) throw new ArchiveError(`Script ${s.path.join('.')} points at missing object ${d}`);
        if (obj.length !== s.source.size) warnings.push(`Size mismatch for ${s.path.join('.')}`);
        source = obj;
      } else source = s.source.text;
      scripts.push({ instancePath: s.path, className: s.className, referent: s.referent, file: files[i], digest: d, source });
    });
  }
  return { bytes, manifest, digest, objects, placeRecord, place, scripts, warnings };
}

// ---------------------------------------------------------------- file names

const EXT: Record<string, string> = {
  Script: '.server.luau',
  LocalScript: '.client.luau',
  ModuleScript: '.luau',
};

const RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i;

/** Make one path component safe on Windows, macOS and Linux. */
export function sanitizeName(name: string): string {
  let s = name.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_');
  s = s.replace(/[. ]+$/, (m) => '_'.repeat(m.length));
  if (s === '') s = '_';
  if (RESERVED.test(s.split('.')[0])) s = s + '_';
  return s;
}

/**
 * Map instance paths to unique, filesystem-safe relative paths.
 * A script's children live in a folder next to it: `Foo.luau` + `Foo/Bar.luau`.
 * Collisions (including case-only ones) get a ` (2)`, ` (3)` ... suffix.
 */
export function assignFileNames(items: { path: string[]; className: string }[]): string[] {
  const used = new Set<string>();
  return items.map(({ path, className }) => {
    const dirs = path.slice(0, -1).map(sanitizeName);
    const base = sanitizeName(path[path.length - 1] ?? 'Script');
    const ext = EXT[className] ?? '.luau';
    const prefix = dirs.length ? dirs.join('/') + '/' : '';
    let candidate = `${prefix}${base}${ext}`;
    for (let n = 2; used.has(candidate.toLowerCase()); n++) candidate = `${prefix}${base} (${n})${ext}`;
    used.add(candidate.toLowerCase());
    return candidate;
  });
}

// ---------------------------------------------------------------- rebuild

/**
 * Build a new .rbx from `base`, replacing the source of some scripts
 * (keyed by referent). Digests, sizes, the place and the manifest are all
 * recomputed. With no edits the output is byte-identical to a Studio save.
 */
export function rebuildArchive(
  base: RbxArchive,
  edits: Map<number, Uint8Array> = new Map(),
  codecs: Codecs = defaultCodecs,
): Uint8Array {
  const objects = new Map(base.objects);
  const contents = base.manifest.contents.map((r) => ({ ...r }));

  if (edits.size) {
    if (!base.place || !base.placeRecord?.objectDigest) throw new ArchiveError('Archive has no place to edit');
    const oldScriptDigests = new Set(base.scripts.map((s) => s.digest).filter((d): d is string => !!d));
    const updates = new Map<number, SourceRef>();
    const byRef = new Map(base.scripts.map((s) => [s.referent, s]));
    for (const [ref, text] of edits) {
      const s = byRef.get(ref);
      if (!s) throw new ArchiveError(`Unknown script referent ${ref}`);
      if (s.digest === undefined) updates.set(ref, { kind: 'inline', text });
      else {
        const d = base.digest(text);
        if (d === s.digest) continue;
        objects.set(d, text);
        const old = base.place.scripts.find((x) => x.referent === ref)!.source;
        updates.set(ref, { kind: 'ref', digest: d, size: text.length, rawKind: old.kind === 'ref' ? old.rawKind : 1 });
      }
    }
    if (updates.size) {
      const oldPlaceDigest = base.placeRecord.objectDigest;
      const newPlace = patchSources(base.objects.get(oldPlaceDigest)!, updates, codecs);
      const newPlaceDigest = base.digest(newPlace);
      objects.set(newPlaceDigest, newPlace);
      for (const r of contents) if (r.path === base.placeRecord.path) r.objectDigest = newPlaceDigest;

      // Script objects now in use
      const liveScriptDigests = new Set<string>();
      for (const s of base.scripts) {
        const u = updates.get(s.referent);
        const d = u && u.kind === 'ref' ? u.digest : s.digest;
        if (d) liveScriptDigests.add(d);
      }
      const keep = contents.filter((r) => r.path !== undefined || !r.objectDigest || !oldScriptDigests.has(r.objectDigest) || liveScriptDigests.has(r.objectDigest));
      const present = new Set(keep.filter((r) => r.path === undefined).map((r) => r.objectDigest));
      for (const d of liveScriptDigests) if (!present.has(d)) keep.push({ kind: 'content', objectDigest: d });
      contents.length = 0;
      contents.push(...keep);
    }
  }

  // Studio order: records with a path first (original order), then pathless records sorted by digest.
  const withPath = contents.filter((r) => r.path !== undefined);
  const pathless = contents
    .filter((r) => r.path === undefined)
    .sort((a, b) => ((a.objectDigest ?? '') < (b.objectDigest ?? '') ? -1 : (a.objectDigest ?? '') > (b.objectDigest ?? '') ? 1 : 0));
  const manifest: Manifest = { header: base.manifest.header, package: base.manifest.package, contents: [...withPath, ...pathless] };

  const entries: ZipEntry[] = [{ name: 'manifest.jsonl', data: new TextEncoder().encode(serializeManifest(manifest)) }];
  const written = new Set<string>();
  for (const r of manifest.contents) {
    if (!r.objectDigest || written.has(r.objectDigest)) continue;
    written.add(r.objectDigest);
    entries.push({ name: `objects/${r.objectDigest}`, data: objects.get(r.objectDigest)! });
  }
  return writeZip(entries);
}
