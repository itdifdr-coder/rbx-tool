/**
 * manifest.jsonl records, as documented at
 * https://create.roblox.com/docs/format/rbx
 */

export interface HeaderRecord {
  kind: 'header';
  version: number;
  digestAlgorithm: string;
  [extra: string]: unknown;
}

export interface PackageRecord {
  kind: 'package';
  type: string;
  place?: string;
  [extra: string]: unknown;
}

export interface AssetRef {
  id: number;
  version?: number;
  tag?: string;
}

export interface ContentRecord {
  kind: 'content';
  path?: string;
  objectDigest?: string;
  asset?: AssetRef;
  metadata?: Record<string, unknown>;
  [extra: string]: unknown;
}

export type ManifestRecord = HeaderRecord | PackageRecord | ContentRecord;

export interface Manifest {
  header: HeaderRecord;
  package: PackageRecord;
  contents: ContentRecord[];
}

export class ManifestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ManifestError';
  }
}

const MAX_PATH = 128;

export function validatePath(path: string, what = 'path'): void {
  if (path.length === 0) throw new ManifestError(`Empty ${what}`);
  if (path.length > MAX_PATH) throw new ManifestError(`${what} longer than ${MAX_PATH} characters: ${path}`);
  if (path.includes('\\')) throw new ManifestError(`${what} must use forward slashes: ${path}`);
  if (path.startsWith('/')) throw new ManifestError(`${what} must be relative: ${path}`);
  for (const part of path.split('/')) {
    if (part === '.' || part === '..') throw new ManifestError(`${what} contains a reserved component: ${path}`);
    if (part === '') throw new ManifestError(`${what} contains an empty component: ${path}`);
  }
}

export function parseManifest(text: string): Manifest {
  const lines = text.split('\n').filter((l) => l.trim() !== '');
  const records: ManifestRecord[] = lines.map((line, i) => {
    let rec: unknown;
    try {
      rec = JSON.parse(line);
    } catch {
      throw new ManifestError(`manifest.jsonl line ${i + 1} is not valid JSON`);
    }
    if (!rec || typeof rec !== 'object' || typeof (rec as { kind?: unknown }).kind !== 'string') {
      throw new ManifestError(`manifest.jsonl line ${i + 1} has no "kind"`);
    }
    return rec as ManifestRecord;
  });
  const [header, pkg, ...rest] = records;
  if (!header || header.kind !== 'header') throw new ManifestError('First manifest record must be a header');
  if (typeof header.version !== 'number') throw new ManifestError('Header has no numeric version');
  if (header.version !== 1) throw new ManifestError(`Unsupported archive version ${header.version}`);
  if (typeof header.digestAlgorithm !== 'string') throw new ManifestError('Header has no digestAlgorithm');
  if (!pkg || pkg.kind !== 'package') throw new ManifestError('Second manifest record must be a package');
  const seen = new Set<string>();
  for (const r of rest) {
    if (r.kind !== 'content') throw new ManifestError(`Unexpected record kind "${r.kind}" after package`);
    if (r.objectDigest === undefined && r.asset === undefined) {
      throw new ManifestError('Content record needs objectDigest or asset');
    }
    if (r.path !== undefined) {
      validatePath(r.path, 'content path');
      if (seen.has(r.path)) throw new ManifestError(`Duplicate content path: ${r.path}`);
      seen.add(r.path);
    }
  }
  return { header, package: pkg, contents: rest as ContentRecord[] };
}

/** Serialize exactly like Roblox Studio: compact JSON, one record per line, trailing newline. */
export function serializeManifest(m: Manifest): string {
  return [m.header, m.package, ...m.contents].map((r) => JSON.stringify(r)).join('\n') + '\n';
}
