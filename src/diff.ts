import type { RbxArchive, ScriptFile } from './archive.js';

export type ChangeStatus = 'added' | 'removed' | 'modified';

export interface ScriptChange {
  status: ChangeStatus;
  /** Instance path joined with "/", e.g. "ServerScriptService/Main". */
  path: string;
  className: string;
  before?: ScriptFile;
  after?: ScriptFile;
  linesAdded: number;
  linesRemoved: number;
}

export interface ArchiveDiff {
  changes: ScriptChange[];
  unchanged: number;
}

const dec = new TextDecoder();

export function splitLines(text: string): string[] {
  if (text === '') return [];
  const lines = text.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

function keyed(a: RbxArchive): Map<string, ScriptFile> {
  // Same instance path can occur twice (siblings with equal names): disambiguate by order.
  const m = new Map<string, ScriptFile>();
  for (const s of a.scripts) {
    const base = `${s.instancePath.join('/')}`;
    let k = base;
    for (let n = 2; m.has(k); n++) k = `${base} (${n})`;
    m.set(k, s);
  }
  return m;
}

export function diffArchives(a: RbxArchive, b: RbxArchive): ArchiveDiff {
  const A = keyed(a);
  const B = keyed(b);
  const changes: ScriptChange[] = [];
  let unchanged = 0;
  for (const [k, sa] of A) {
    const sb = B.get(k);
    if (!sb) {
      changes.push({ status: 'removed', path: k, className: sa.className, before: sa, linesAdded: 0, linesRemoved: splitLines(dec.decode(sa.source)).length });
    } else if (!bytesEqual(sa.source, sb.source)) {
      const ops = diffLines(splitLines(dec.decode(sa.source)), splitLines(dec.decode(sb.source)));
      changes.push({
        status: 'modified', path: k, className: sb.className, before: sa, after: sb,
        linesAdded: ops.filter((o) => o.op === '+').length,
        linesRemoved: ops.filter((o) => o.op === '-').length,
      });
    } else unchanged++;
  }
  for (const [k, sb] of B) {
    if (!A.has(k)) changes.push({ status: 'added', path: k, className: sb.className, after: sb, linesAdded: splitLines(dec.decode(sb.source)).length, linesRemoved: 0 });
  }
  changes.sort((x, y) => (x.path < y.path ? -1 : x.path > y.path ? 1 : 0));
  return { changes, unchanged };
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

// ---------------------------------------------------------------- line diff (Myers, O(ND))

export interface LineOp {
  op: ' ' | '+' | '-';
  text: string;
  /** 1-based line numbers in the old / new text. */
  a?: number;
  b?: number;
}

export function diffLines(a: string[], b: string[]): LineOp[] {
  const n = a.length;
  const m = b.length;
  const max = n + m;
  const v = new Int32Array(2 * max + 2);
  const trace: Int32Array[] = [];
  outer: for (let d = 0; d <= max; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[max + k - 1] < v[max + k + 1]) ? v[max + k + 1] : v[max + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) { x++; y++; }
      v[max + k] = x;
      if (x >= n && y >= m) break outer;
    }
  }
  const ops: LineOp[] = [];
  let x = n;
  let y = m;
  for (let d = trace.length - 1; d >= 0; d--) {
    const vv = trace[d];
    const k = x - y;
    const prevK = k === -d || (k !== d && vv[max + k - 1] < vv[max + k + 1]) ? k + 1 : k - 1;
    const prevX = vv[max + prevK];
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) { ops.push({ op: ' ', text: a[x - 1], a: x, b: y }); x--; y--; }
    if (d > 0) {
      if (x === prevX) { ops.push({ op: '+', text: b[y - 1], b: y }); y--; }
      else { ops.push({ op: '-', text: a[x - 1], a: x }); x--; }
    }
  }
  return ops.reverse();
}

/** Render a unified diff (like `diff -u`) with the given context lines. */
export function unifiedDiff(oldText: string, newText: string, oldName: string, newName: string, context = 3): string {
  const ops = diffLines(splitLines(oldText), splitLines(newText));
  if (!ops.some((o) => o.op !== ' ')) return '';
  const out = [`--- ${oldName}`, `+++ ${newName}`];
  let i = 0;
  while (i < ops.length) {
    if (ops[i].op === ' ') { i++; continue; }
    let start = Math.max(0, i - context);
    let end = i;
    // extend hunk while changes are within 2*context of each other
    for (let j = i; j < ops.length; j++) {
      if (ops[j].op !== ' ') end = j;
      else if (j - end > context * 2) break;
    }
    end = Math.min(ops.length - 1, end + context);
    const hunk = ops.slice(start, end + 1);
    const aStart = firstLine(ops, start, 'a');
    const bStart = firstLine(ops, start, 'b');
    const aLen = hunk.filter((o) => o.op !== '+').length;
    const bLen = hunk.filter((o) => o.op !== '-').length;
    out.push(`@@ -${aLen ? aStart : aStart - 1},${aLen} +${bLen ? bStart : bStart - 1},${bLen} @@`);
    for (const o of hunk) out.push(o.op + o.text);
    i = end + 1;
  }
  return out.join('\n') + '\n';
}

function firstLine(ops: LineOp[], from: number, side: 'a' | 'b'): number {
  for (let j = from; j < ops.length; j++) if (ops[j][side] !== undefined) return ops[j][side]!;
  // only insertions/deletions until the end: count lines before `from`
  let c = 0;
  for (let j = 0; j < from; j++) if (ops[j][side] !== undefined) c = ops[j][side]!;
  return c + 1;
}
