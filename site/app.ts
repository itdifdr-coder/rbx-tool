import { openArchive, diffArchives, diffLines, splitLines, writeZip, type RbxArchive, type ScriptFile, type ScriptChange } from '../src/index.js';
import { highlightLines, esc } from './highlight.js';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const dec = new TextDecoder();

interface Loaded { name: string; archive: RbxArchive }
interface Entry {
  key: string;
  file: string;
  className: string;
  status?: ScriptChange['status'];
  script: ScriptFile;
  change?: ScriptChange;
}

let A: Loaded | null = null;
let B: Loaded | null = null;
let entries: Entry[] = [];
let current: Entry | null = null;
let mode: 'source' | 'diff' = 'source';

// ---------------------------------------------------------------- loading

async function readFile(f: File): Promise<Loaded> {
  const bytes = new Uint8Array(await f.arrayBuffer());
  try {
    return { name: f.name, archive: openArchive(bytes) };
  } catch (e) {
    throw new Error(`${f.name}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

async function openFiles(files: File[], asCompare = false): Promise<void> {
  const list = files.filter((f) => f.size > 0).slice(0, 2);
  if (!list.length) return;
  try {
    if (asCompare && A) {
      B = await readFile(list[0]);
    } else if (list.length === 2) {
      const [x, y] = await Promise.all(list.map(readFile));
      // older file first when possible
      [A, B] = list[0].lastModified <= list[1].lastModified ? [x, y] : [y, x];
    } else {
      A = await readFile(list[0]);
      B = null;
    }
    render();
  } catch (e) {
    toast(e instanceof Error ? e.message : String(e), true);
  }
}

// ---------------------------------------------------------------- state -> entries

function buildEntries(): void {
  if (!A) return;
  if (!B) {
    entries = A.archive.scripts.map((s) => ({ key: s.file, file: s.file, className: s.className, script: s }));
    mode = 'source';
    return;
  }
  const d = diffArchives(A.archive, B.archive);
  const changed = new Map(d.changes.map((c) => [c.path, c]));
  const seen = new Set<string>();
  entries = [];
  const keyOf = (s: ScriptFile, used: Set<string>) => {
    let k = s.instancePath.join('/');
    for (let n = 2; used.has(k); n++) k = `${s.instancePath.join('/')} (${n})`;
    used.add(k);
    return k;
  };
  const usedB = new Set<string>();
  for (const s of B.archive.scripts) {
    const k = keyOf(s, usedB);
    seen.add(k);
    const c = changed.get(k);
    entries.push({ key: k, file: s.file, className: s.className, status: c?.status, script: s, change: c });
  }
  const usedA = new Set<string>();
  for (const s of A.archive.scripts) {
    const k = keyOf(s, usedA);
    if (!seen.has(k)) entries.push({ key: k, file: s.file, className: s.className, status: 'removed', script: s, change: changed.get(k) });
  }
  entries.sort((x, y) => (x.file < y.file ? -1 : x.file > y.file ? 1 : 0));
}

// ---------------------------------------------------------------- render

function render(): void {
  buildEntries();
  $('empty').hidden = true;
  $('workspace').hidden = false;
  $('compareBtn').hidden = false;
  renderChips();
  renderMeta();
  renderTree();
  const first = (B ? entries.find((e) => e.status) : null) ?? entries[0] ?? null;
  select(current ? entries.find((e) => e.key === current!.key) ?? first : first);
}

function renderChips(): void {
  const chip = (l: Loaded, cls: string, label: string) =>
    `<span class="chip ${cls}" title="${esc(l.name)}">${label} <b>${esc(l.name)}</b></span>`;
  $('loaded').innerHTML = A ? (B ? chip(A, 'a', 'old') + chip(B, 'b', 'new') : chip(A, '', '')) : '';
}

function renderMeta(): void {
  const a = (B ?? A)!.archive;
  const h = a.manifest.header;
  let html = `
    <div class="row"><span>format</span><b>v${h.version} · ${esc(h.digestAlgorithm)}</b></div>
    <div class="row"><span>objects</span><b>${a.objects.size}</b></div>
    <div class="row"><span>scripts</span><b>${a.scripts.length}</b></div>
    <div class="row"><span>digests</span><b class="ok">verified</b></div>`;
  if (B) {
    const count = (s: string) => entries.filter((e) => e.status === s).length;
    html += `<div class="summary"><span class="tk-num" style="color:var(--mod)">M ${count('modified')}</span>
      <span style="color:var(--add)">A ${count('added')}</span>
      <span style="color:var(--del)">D ${count('removed')}</span>
      <span class="dim">${entries.filter((e) => !e.status).length} same</span></div>`;
  }
  const warnings = [...(A?.archive.warnings ?? []), ...(B?.archive.warnings ?? [])];
  if (warnings.length) html += `<div class="row" title="${esc(warnings.join('\n'))}"><span>warnings</span><b>${warnings.length}</b></div>`;
  $('meta').innerHTML = html;
}

interface TreeNode { dirs: Map<string, TreeNode>; files: Entry[] }

function renderTree(): void {
  const q = $<HTMLInputElement>('filter').value.trim().toLowerCase();
  const changedOnly = q === ':changed';
  const shown = entries.filter((e) => (changedOnly ? !!e.status : !q || e.file.toLowerCase().includes(q)));
  const root: TreeNode = { dirs: new Map(), files: [] };
  for (const e of shown) {
    const parts = e.file.split('/');
    let node = root;
    for (const p of parts.slice(0, -1)) {
      if (!node.dirs.has(p)) node.dirs.set(p, { dirs: new Map(), files: [] });
      node = node.dirs.get(p)!;
    }
    node.files.push(e);
  }
  const kind = (c: string) => (c === 'Script' ? 'S' : c === 'LocalScript' ? 'L' : 'M');
  const mark = { added: 'A', removed: 'D', modified: 'M' } as const;
  const draw = (node: TreeNode, depth: number): string => {
    let html = '';
    for (const [name, child] of [...node.dirs].sort(([a], [b]) => a.localeCompare(b))) {
      const hasChange = B && hasStatus(child);
      const open = q || depth === 0 || hasChange ? ' open' : '';
      html += `<details${open}><summary>${esc(name)}</summary><div class="children">${draw(child, depth + 1)}</div></details>`;
    }
    for (const e of node.files) {
      const label = e.file.split('/').pop()!;
      html += `<a href="#" data-key="${esc(e.key)}" class="${e.status ?? ''}" title="${esc(e.script.instancePath.join('.'))}">
        <span class="kind ${kind(e.className)}">${kind(e.className)}</span><span class="label">${esc(label)}</span>
        ${e.status ? `<span class="status ${e.status}">${mark[e.status]}</span>` : ''}</a>`;
    }
    return html;
  };
  $('tree').innerHTML = shown.length ? draw(root, 0) : `<div class="none">No scripts match.</div>`;
  markActive();
}

function hasStatus(n: TreeNode): boolean {
  return n.files.some((f) => f.status) || [...n.dirs.values()].some(hasStatus);
}

function markActive(): void {
  for (const a of $('tree').querySelectorAll('a')) a.classList.toggle('active', a.dataset.key === current?.key);
}

function select(e: Entry | null, explicitMode?: 'source' | 'diff'): void {
  current = e;
  markActive();
  if (!e) {
    $('viewerHead').innerHTML = '';
    $('code').innerHTML = `<div class="placeholder">This archive has no scripts.</div>`;
    return;
  }
  mode = explicitMode ?? (e.status === 'modified' ? 'diff' : 'source');
  const parts = e.script.instancePath.map((p) => esc(p)).join('<span class="sep">›</span>');
  const tabs = e.status === 'modified'
    ? `<div class="tabs"><button data-mode="diff" class="${mode === 'diff' ? 'on' : ''}">Changes</button><button data-mode="source" class="${mode === 'source' ? 'on' : ''}">Source</button></div>`
    : '';
  const stat = e.change ? `<span style="color:var(--add)">+${e.change.linesAdded}</span> <span style="color:var(--del)">-${e.change.linesRemoved}</span> · ` : '';
  $('viewerHead').innerHTML = `
    <div class="path" title="${esc(e.file)}">${parts}</div>
    <div class="info">${stat}${esc(e.className)} · ${e.script.source.length.toLocaleString()} B</div>
    ${tabs}
    <button class="btn ghost small" id="copy">Copy</button>
    <button class="btn ghost small" id="dl">Download</button>`;
  $('copy').onclick = () => navigator.clipboard.writeText(dec.decode(e.script.source)).then(() => toast('Copied'));
  $('dl').onclick = () => download(new Blob([e.script.source as BlobPart], { type: 'text/plain' }), e.file.split('/').pop()!);
  for (const b of $('viewerHead').querySelectorAll<HTMLButtonElement>('.tabs button')) {
    b.onclick = () => select(e, b.dataset.mode as 'source' | 'diff');
  }
  $('code').innerHTML = mode === 'diff' && e.change?.before && e.change.after ? renderDiff(e.change) : renderSource(e.script);
  $('code').scrollTop = 0;
}

function renderSource(s: ScriptFile): string {
  const lines = highlightLines(dec.decode(s.source));
  return `<pre class="code">${lines.map((l) => `<span class="l">${l || ' '}</span>`).join('')}</pre>`;
}

function renderDiff(c: ScriptChange): string {
  const a = splitLines(dec.decode(c.before!.source));
  const b = splitLines(dec.decode(c.after!.source));
  const hlA = highlightLines(a.join('\n'));
  const hlB = highlightLines(b.join('\n'));
  const ops = diffLines(a, b);
  const ctx = 4;
  const keep = ops.map(() => false);
  ops.forEach((o, i) => {
    if (o.op !== ' ') for (let j = Math.max(0, i - ctx); j <= Math.min(ops.length - 1, i + ctx); j++) keep[j] = true;
  });
  let html = '<pre class="code diff">';
  let skipping = false;
  ops.forEach((o, i) => {
    if (!keep[i]) {
      if (!skipping) html += `<span class="hunk">⋯</span>`;
      skipping = true;
      return;
    }
    skipping = false;
    const cls = o.op === '+' ? 'add' : o.op === '-' ? 'del' : '';
    const text = o.op === '+' ? hlB[o.b! - 1] : hlA[o.a! - 1];
    html += `<span class="l ${cls}"><span class="nb">${o.a ?? ''}</span><span class="nb">${o.b ?? ''}</span><span class="sign">${o.op === ' ' ? '' : o.op}</span>${text || ' '}</span>`;
  });
  return html + '</pre>';
}

// ---------------------------------------------------------------- helpers

function download(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

let toastTimer: number | undefined;
function toast(msg: string, error = false): void {
  const t = $('toast');
  t.textContent = msg;
  t.className = 'toast' + (error ? ' error' : '');
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => (t.hidden = true), error ? 7000 : 1800);
}

// ---------------------------------------------------------------- events

$('tree').addEventListener('click', (ev) => {
  const a = (ev.target as HTMLElement).closest('a');
  if (!a) return;
  ev.preventDefault();
  select(entries.find((e) => e.key === a.dataset.key) ?? null);
});
$('filter').addEventListener('input', renderTree);
document.addEventListener('keydown', (ev) => {
  if (ev.key === '/' && document.activeElement !== $('filter') && !$('workspace').hidden) {
    ev.preventDefault();
    $('filter').focus();
  }
});
for (const id of ['pick', 'pickEmpty']) {
  $<HTMLInputElement>(id).addEventListener('change', (ev) => {
    const input = ev.target as HTMLInputElement;
    openFiles([...(input.files ?? [])]);
    input.value = '';
  });
}
$<HTMLInputElement>('pickB').addEventListener('change', (ev) => {
  const input = ev.target as HTMLInputElement;
  openFiles([...(input.files ?? [])], true);
  input.value = '';
});
$('downloadAll').addEventListener('click', () => {
  const src = (B ?? A)!;
  const zip = writeZip(src.archive.scripts.map((s) => ({ name: s.file, data: s.source })));
  download(new Blob([zip as BlobPart], { type: 'application/zip' }), src.name.replace(/\.rbx$/i, '') + '-scripts.zip');
});

let dragDepth = 0;
window.addEventListener('dragenter', (e) => { e.preventDefault(); dragDepth++; $('dropping').hidden = false; });
window.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; $('dropping').hidden = true; } });
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => {
  e.preventDefault();
  dragDepth = 0;
  $('dropping').hidden = true;
  const files = [...(e.dataTransfer?.files ?? [])];
  // Dropping a single file while one is open: compare against it if Shift is held.
  openFiles(files, e.shiftKey && files.length === 1);
});
