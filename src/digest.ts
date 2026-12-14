import { blake3 } from '@noble/hashes/blake3.js';
import { sha256 } from '@noble/hashes/sha2.js';

/**
 * Content digests. Roblox Studio writes `"digestAlgorithm":"blake3-128"`:
 * BLAKE3 with a 16-byte output over the object's raw bytes, encoded as
 * lowercase hex (verified on real archives saved by Studio).
 * Other algorithms are accepted in the `<name>-<bits>` form when possible.
 */
export type DigestFn = (data: Uint8Array) => string;

export function toHex(b: Uint8Array): string {
  let s = '';
  for (let i = 0; i < b.length; i++) s += b[i].toString(16).padStart(2, '0');
  return s;
}

export function fromHex(s: string): Uint8Array {
  if (s.length % 2 || /[^0-9a-f]/i.test(s)) throw new Error(`Invalid hex digest: ${s}`);
  const out = new Uint8Array(s.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(s.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function getDigest(algorithm: string): DigestFn {
  const m = /^(blake3|sha256)(?:-(\d+))?$/.exec(algorithm.toLowerCase());
  if (!m) throw new Error(`Unsupported digest algorithm "${algorithm}"`);
  const bits = m[2] ? Number(m[2]) : 256;
  if (bits % 8 || bits <= 0) throw new Error(`Bad digest size in "${algorithm}"`);
  const bytes = bits / 8;
  if (m[1] === 'blake3') return (d) => toHex(blake3(d, { dkLen: bytes }));
  if (bytes > 32) throw new Error(`sha256 cannot produce ${bits} bits`);
  return (d) => toHex(sha256(d).subarray(0, bytes));
}

export const DEFAULT_DIGEST_ALGORITHM = 'blake3-128';
