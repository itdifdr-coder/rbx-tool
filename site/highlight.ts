// Small Luau syntax highlighter. Returns HTML-escaped markup, one entry per line.

const KEYWORDS = new Set([
  'and', 'break', 'continue', 'do', 'else', 'elseif', 'end', 'export', 'false', 'for', 'function',
  'if', 'in', 'local', 'nil', 'not', 'or', 'repeat', 'return', 'then', 'true', 'type', 'typeof',
  'until', 'while', 'self',
]);
const GLOBALS = new Set([
  'game', 'workspace', 'script', 'task', 'math', 'string', 'table', 'coroutine', 'buffer', 'bit32',
  'utf8', 'os', 'debug', 'Enum', 'Instance', 'Vector2', 'Vector3', 'CFrame', 'Color3', 'UDim',
  'UDim2', 'TweenInfo', 'BrickColor', 'NumberRange', 'NumberSequence', 'ColorSequence', 'Ray',
  'RaycastParams', 'OverlapParams', 'Region3', 'Rect', 'print', 'warn', 'error', 'require', 'pcall',
  'xpcall', 'assert', 'pairs', 'ipairs', 'next', 'select', 'tostring', 'tonumber', 'setmetatable',
  'getmetatable', 'rawget', 'rawset', 'rawequal', 'unpack', 'tick', 'time', 'wait', 'spawn', 'delay',
  'shared', '_G', 'DateTime', 'Random', 'Font', 'PhysicalProperties', 'Axes', 'Faces',
]);

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

type Tok = [cls: string, text: string];

function longBracketEnd(src: string, i: number): [level: number, start: number] | null {
  // src[i] === '['
  let j = i + 1;
  while (src[j] === '=') j++;
  if (src[j] !== '[') return null;
  return [j - i - 1, j + 1];
}

export function tokenize(src: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  const n = src.length;
  while (i < n) {
    const c = src[i];
    // comments
    if (c === '-' && src[i + 1] === '-') {
      if (src[i + 2] === '[') {
        const lb = longBracketEnd(src, i + 2);
        if (lb) {
          const close = ']' + '='.repeat(lb[0]) + ']';
          const end = src.indexOf(close, lb[1]);
          const stop = end < 0 ? n : end + close.length;
          out.push(['com', src.slice(i, stop)]);
          i = stop;
          continue;
        }
      }
      const nl = src.indexOf('\n', i);
      const stop = nl < 0 ? n : nl;
      out.push(['com', src.slice(i, stop)]);
      i = stop;
      continue;
    }
    // long strings
    if (c === '[') {
      const lb = longBracketEnd(src, i);
      if (lb) {
        const close = ']' + '='.repeat(lb[0]) + ']';
        const end = src.indexOf(close, lb[1]);
        const stop = end < 0 ? n : end + close.length;
        out.push(['str', src.slice(i, stop)]);
        i = stop;
        continue;
      }
    }
    // quoted strings (incl. `interpolated`)
    if (c === '"' || c === "'" || c === '`') {
      let j = i + 1;
      while (j < n && src[j] !== c && src[j] !== '\n') j += src[j] === '\\' ? 2 : 1;
      j = Math.min(n, j + 1);
      out.push(['str', src.slice(i, j)]);
      i = j;
      continue;
    }
    // numbers
    if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(src[i + 1] ?? ''))) {
      const m = /^(0[xX][0-9a-fA-F_]+|0[bB][01_]+|[0-9_]*\.?[0-9_]+(?:[eE][+-]?[0-9]+)?)/.exec(src.slice(i, i + 64));
      const t = m ? m[0] : c;
      out.push(['num', t]);
      i += t.length;
      continue;
    }
    // identifiers
    if (/[A-Za-z_]/.test(c)) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_]/.test(src[j])) j++;
      const word = src.slice(i, j);
      let k = j;
      while (src[k] === ' ') k++;
      const prev = out.length ? out[out.length - 1][1] : '';
      const isField = prev.endsWith('.') || prev.endsWith(':');
      const cls = KEYWORDS.has(word) ? 'kw'
        : src[k] === '(' || src[k] === '"' || src[k] === '{' ? 'fn'
        : !isField && GLOBALS.has(word) ? 'glob' : '';
      out.push([cls, word]);
      i = j;
      continue;
    }
    if (/[=~<>+\-*/%^#.:]/.test(c)) {
      let j = i + 1;
      while (j < n && /[=~<>.:]/.test(src[j]) && j - i < 3) j++;
      out.push(['op', src.slice(i, j)]);
      i = j;
      continue;
    }
    // plain run
    let j = i + 1;
    while (j < n && !/[-\[\"'`0-9A-Za-z_=~<>+*/%^#.:]/.test(src[j])) j++;
    out.push(['', src.slice(i, j)]);
    i = j;
  }
  return out;
}

/** Highlighted HTML split by line, so each line can be wrapped separately. */
export function highlightLines(src: string): string[] {
  const lines: string[] = [''];
  for (const [cls, text] of tokenize(src)) {
    const parts = text.split('\n');
    parts.forEach((p, idx) => {
      if (idx > 0) lines.push('');
      if (p) lines[lines.length - 1] += cls ? `<span class="tk-${cls}">${esc(p)}</span>` : esc(p);
    });
  }
  if (lines.length > 1 && lines[lines.length - 1] === '' && src.endsWith('\n')) lines.pop();
  return lines;
}

export { esc };
