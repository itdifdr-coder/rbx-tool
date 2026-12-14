#!/usr/bin/env node
import { writeFile } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { loadArchive, packDir, unpackToDir } from './node.js';
import { diffArchives, unifiedDiff } from './diff.js';

const HELP = `rbx - tools for Roblox Archive (.rbx) files

Usage:
  rbx unpack <file.rbx> [-o <dir>] [--force]   Extract scripts with readable names
  rbx pack <dir> [-o <file.rbx>]               Rebuild an .rbx from an unpacked folder
  rbx diff <old.rbx> <new.rbx> [-p] [--json]   Show which scripts changed
  rbx info <file.rbx> [--json]                 Verify an archive and list its scripts

Options:
  -o, --out <path>   Output folder (unpack) or file (pack)
  -f, --force        Unpack into a non-empty folder
  -p, --patch        Print a unified diff of each changed script
      --json         Machine-readable output
      --exit-code    diff: exit with 1 when scripts differ
      --no-color     Disable colors
  -h, --help         Show this help
  -v, --version      Show version
`;

interface Args {
  _: string[];
  out?: string;
  force: boolean;
  patch: boolean;
  json: boolean;
  exitCode: boolean;
  color: boolean;
}

function parseArgs(argv: string[]): Args {
  const a: Args = { _: [], force: false, patch: false, json: false, exitCode: false, color: !process.env.NO_COLOR && process.stdout.isTTY === true };
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    switch (t) {
      case '-o': case '--out': a.out = argv[++i]; if (!a.out) fail(`${t} needs a value`); break;
      case '-f': case '--force': a.force = true; break;
      case '-p': case '--patch': a.patch = true; break;
      case '--json': a.json = true; break;
      case '--exit-code': a.exitCode = true; break;
      case '--no-color': a.color = false; break;
      case '--color': a.color = true; break;
      case '-h': case '--help': process.stdout.write(HELP); process.exit(0);
      case '-v': case '--version': process.stdout.write('0.1.0\n'); process.exit(0);
      default:
        if (t.startsWith('-')) fail(`Unknown option ${t}`);
        a._.push(t);
    }
  }
  return a;
}

function fail(msg: string): never {
  process.stderr.write(`rbx: ${msg}\n`);
  process.exit(2);
}

const paint = (on: boolean) => ({
  red: (s: string) => (on ? `\x1b[31m${s}\x1b[0m` : s),
  green: (s: string) => (on ? `\x1b[32m${s}\x1b[0m` : s),
  yellow: (s: string) => (on ? `\x1b[33m${s}\x1b[0m` : s),
  cyan: (s: string) => (on ? `\x1b[36m${s}\x1b[0m` : s),
  dim: (s: string) => (on ? `\x1b[2m${s}\x1b[0m` : s),
  bold: (s: string) => (on ? `\x1b[1m${s}\x1b[0m` : s),
});

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const [cmd, ...rest] = args._;
  const c = paint(args.color);
  const dec = new TextDecoder();

  switch (cmd) {
    case 'unpack': {
      const file = rest[0] ?? fail('unpack needs an .rbx file');
      const out = resolve(args.out ?? basename(file).replace(/\.rbx$/i, ''));
      const { archive, files } = await unpackToDir(file, out, { force: args.force });
      for (const w of archive.warnings) process.stderr.write(c.yellow(`warning: ${w}\n`));
      process.stdout.write(`Unpacked ${files.length} scripts to ${out}\n`);
      return;
    }
    case 'pack': {
      const dir = rest[0] ?? fail('pack needs a folder');
      const out = resolve(args.out ?? `${resolve(dir)}.rbx`);
      const { bytes, changed, ignored } = await packDir(dir);
      for (const f of ignored) process.stderr.write(c.yellow(`warning: ${f} is not in the original place and was ignored (adding scripts is not supported yet)\n`));
      await writeFile(out, bytes);
      process.stdout.write(`Packed ${out} (${changed.length} script${changed.length === 1 ? '' : 's'} changed)\n`);
      for (const f of changed) process.stdout.write(`  ${c.yellow('M')} ${f}\n`);
      return;
    }
    case 'diff': {
      if (rest.length < 2) fail('diff needs two .rbx files');
      const [a, b] = await Promise.all([loadArchive(rest[0]), loadArchive(rest[1])]);
      const d = diffArchives(a, b);
      if (args.json) {
        process.stdout.write(JSON.stringify({
          unchanged: d.unchanged,
          changes: d.changes.map((x) => ({ status: x.status, path: x.path, className: x.className, linesAdded: x.linesAdded, linesRemoved: x.linesRemoved })),
        }, null, 2) + '\n');
      } else if (!d.changes.length) {
        process.stdout.write(`No script changes (${d.unchanged} scripts identical)\n`);
      } else {
        for (const x of d.changes) {
          const tag = x.status === 'added' ? c.green('A') : x.status === 'removed' ? c.red('D') : c.yellow('M');
          const stats = `${c.green('+' + x.linesAdded)} ${c.red('-' + x.linesRemoved)}`;
          process.stdout.write(`${tag} ${x.path} ${c.dim(`(${x.className})`)} ${stats}\n`);
        }
        process.stdout.write(c.dim(`${d.changes.length} changed, ${d.unchanged} unchanged\n`));
        if (args.patch) {
          for (const x of d.changes) {
            const before = x.before ? dec.decode(x.before.source) : '';
            const after = x.after ? dec.decode(x.after.source) : '';
            const patch = unifiedDiff(before, after, x.before ? `a/${x.before.file}` : '/dev/null', x.after ? `b/${x.after.file}` : '/dev/null');
            process.stdout.write('\n' + patch.split('\n').map((l) =>
              l.startsWith('+++') || l.startsWith('---') ? c.bold(l)
                : l.startsWith('@@') ? c.cyan(l)
                : l.startsWith('+') ? c.green(l)
                : l.startsWith('-') ? c.red(l) : l).join('\n'));
          }
        }
      }
      if (args.exitCode && d.changes.length) process.exitCode = 1;
      return;
    }
    case 'info': {
      const file = rest[0] ?? fail('info needs an .rbx file');
      const a = await loadArchive(file);
      if (args.json) {
        process.stdout.write(JSON.stringify({
          header: a.manifest.header,
          package: a.manifest.package,
          objects: a.objects.size,
          scripts: a.scripts.map((s) => ({ file: s.file, className: s.className, path: s.instancePath.join('/'), digest: s.digest, bytes: s.source.length })),
          warnings: a.warnings,
        }, null, 2) + '\n');
        return;
      }
      process.stdout.write(`${c.bold(basename(file))}: valid .rbx v${a.manifest.header.version}, ${a.manifest.header.digestAlgorithm}, ${a.objects.size} objects, ${a.scripts.length} scripts\n`);
      for (const s of a.scripts) process.stdout.write(`  ${s.file} ${c.dim(`${s.source.length} B`)}\n`);
      for (const w of a.warnings) process.stderr.write(c.yellow(`warning: ${w}\n`));
      return;
    }
    case undefined:
      process.stdout.write(HELP);
      return;
    default:
      fail(`Unknown command "${cmd}". Run "rbx --help".`);
  }
}

main().catch((e: unknown) => {
  process.stderr.write(`rbx: ${e instanceof Error ? e.message : String(e)}\n`);
  process.exit(1);
});
