// Bundles the static viewer into site-dist/ (deployed to GitHub Pages).
import { build } from 'esbuild';
import { cp, mkdir, rm } from 'node:fs/promises';

const out = 'site-dist';
await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });
await build({
  entryPoints: ['site/app.ts'],
  bundle: true,
  format: 'esm',
  target: 'es2022',
  minify: true,
  outfile: `${out}/app.js`,
  logLevel: 'info',
});
await cp('site/index.html', `${out}/index.html`);
await cp('site/style.css', `${out}/style.css`);
console.log(`Site built in ${out}/`);
