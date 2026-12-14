# rbx-tool

Work with **Roblox Archive (`.rbx`)** files outside Roblox Studio. You can unpack the scripts into a folder with readable names, edit them in any editor, pack them back with correct digests, and see which scripts changed between two saves.

- **CLI and library** for Node.js, written in TypeScript
- **Web viewer**: drop an `.rbx` into the page and browse its scripts. Nothing is uploaded.
- Free and open source (MIT). No servers: the viewer is a static page on GitHub Pages.

![Demo](docs/demo.gif)

> Live viewer: **https://itdifdr-coder.github.io/rbx-tool/**

## Why

The `.rbx` format ([docs](https://create.roblox.com/docs/format/rbx)) is a ZIP with a `manifest.jsonl` and an `objects/` folder. Every script's source is stored as a separate object, and the object's name is a hash. Open the ZIP and you see this:

```
objects/0028bfc49b3e0f2fdd0a0cfcce263c25
objects/031b267c82c33059a0c34213bd6bb70f
...
```

The script names exist only inside the binary place file. `rbx-tool` reads them from there, so after unpacking you get this:

```
ServerScriptService/RoundManager.server.luau
ReplicatedStorage/Config.luau
StarterPlayer/StarterPlayerScripts/UI.client.luau
```

## Install

Requires Node.js 22 or newer.

```sh
npm install -g rbx-tool      # provides the `rbx` command
# or run once without installing
npx rbx-tool --help
```

## CLI

### unpack

```sh
rbx unpack MyPlace.rbx -o MyPlace
```

```
Unpacked 65 scripts to /home/me/MyPlace
```

```
MyPlace/
├── .rbx/
│   ├── base.rbx          # the original archive, used by `pack`
│   └── scripts.json      # file ↔ instance mapping
├── ReplicatedFirst/
│   └── LoadingScreen.client.luau
├── ReplicatedStorage/
│   ├── Config.luau
│   └── Config/           # children of a script go in a folder next to it
│       └── Defaults.luau
└── ServerScriptService/
    └── RoundManager.server.luau
```

File extensions follow the Rojo convention: `Script` → `.server.luau`, `LocalScript` → `.client.luau`, `ModuleScript` → `.luau`. Names that are not valid file names (for example `What?` or `CON`) are made safe. If two siblings share a name, the second gets ` (2)`.

### pack

Edit any `.luau` file, then:

```sh
rbx pack MyPlace -o MyPlace-edited.rbx
```

```
Packed /home/me/MyPlace-edited.rbx (1 script changed)
  M ServerScriptService/RoundManager.server.luau
```

`pack` writes the new source objects, recomputes every digest, and updates the `Source` references inside `Place.rbxl`, the `manifest.jsonl`, and the ZIP. Only the chunks of the place that actually changed are re-encoded. **With no edits, the output is byte-for-byte identical to the file Studio saved.**

### diff

```sh
rbx diff yesterday.rbx today.rbx
```

```
M ReplicatedStorage/Config (ModuleScript) +1 -1
A ServerScriptService/TestScript (Script) +2 -0
2 changed, 64 unchanged
```

Add `-p` to also print a unified diff:

```diff
--- a/ReplicatedStorage/Config.luau
+++ b/ReplicatedStorage/Config.luau
@@ -1,3 +1,3 @@
 return {
-	WalkSpeed = 16,
+	WalkSpeed = 20,
 }
```

`--json` prints machine-readable output. `--exit-code` exits with status 1 when scripts differ, which is useful in CI.

### info

```sh
rbx info MyPlace.rbx
```

```
MyPlace.rbx: valid .rbx v1, blake3-128, 66 objects, 65 scripts
  ReplicatedFirst/LoadingScreen.client.luau 9897 B
  ...
```

Every command checks that each object matches its digest. A tampered or corrupt archive is rejected.

## Library

```ts
import { readFile, writeFile } from 'node:fs/promises';
import { openArchive, rebuildArchive, diffArchives } from 'rbx-tool';
import { nodeCodecs } from 'rbx-tool/node';

const archive = openArchive(await readFile('MyPlace.rbx'), { codecs: nodeCodecs });

for (const script of archive.scripts) {
  console.log(script.file, script.className, script.source.length);
}

// Change one script and write a new archive
const main = archive.scripts.find((s) => s.file.endsWith('RoundManager.server.luau'))!;
const edited = new TextEncoder().encode('print("hello from rbx-tool")\n');
await writeFile('out.rbx', rebuildArchive(archive, new Map([[main.referent, edited]]), nodeCodecs));

// Compare two archives
const diff = diffArchives(archive, openArchive(await readFile('out.rbx')));
console.log(diff.changes); // [{ status: 'modified', path: 'ServerScriptService/RoundManager', ... }]
```

The core (`rbx-tool`) has no Node.js dependencies and runs in browsers. `rbx-tool/node` adds file system helpers (`unpackToDir`, `packDir`, `loadArchive`) and uses Node's built-in zstd.

## Web viewer

The [viewer](https://itdifdr-coder.github.io/rbx-tool/) is a single static page:

- drop one `.rbx` to browse its scripts as a tree, with Luau syntax highlighting
- drop two `.rbx` files, or use **Compare with…**, to see added, removed and modified scripts with line-by-line changes
- copy or download one script, or download all scripts as a `.zip`
- press `/` to filter, or type `:changed` to show only changed scripts

The file is read by JavaScript in your browser tab and never leaves your computer.

To run it locally:

```sh
npm install
npm run build:site     # outputs site-dist/
npx serve site-dist    # or any static file server
```

## How the format works

These details were checked against real archives saved by Roblox Studio. The public docs leave some of them out:

| Thing | Value |
|---|---|
| Container | ZIP, STORE only, flags `0x0808` (data descriptor + UTF-8), zeroed timestamps |
| Entry order | `manifest.jsonl`, then objects in manifest order |
| Digest | `blake3-128`: BLAKE3 with a 16-byte output over the raw bytes, lowercase hex |
| Manifest | `header`, `package`, `Place.rbxl` content record, then path-less records sorted by digest |
| Script source | **not** in the manifest by path. Inside `Place.rbxl`, the `Source` property uses type `0x82` and stores `u8 1 + 16-byte digest + u64 size` for each script |
| Names | only in the place's instance tree (`INST` / `PROP Name` / `PRNT` chunks) |

When the format changes, please open an issue with a sample file.

## Limitations

- `pack` edits **existing** scripts only. It cannot yet add, delete, rename or move scripts. New `.luau` files are reported and ignored. Make those changes in Studio.
- Only `place` packages are unpacked. `model` packages without a place have no instance tree to name scripts from.
- `pack` keeps bytes exactly as they are. If Git on Windows converts line endings (`core.autocrlf`), every script will look changed. Add `*.luau -text` to `.gitattributes` in the folder you unpack into.
- Reading follows the spec's safety advice: STORE only, at most 100 000 entries, CRC and digest checks on every object.

## Development

```sh
npm install
npm test                                # build + tests (synthetic fixtures)
RBX_SAMPLES=path/to/folder npm test     # also round-trip your own .rbx files
npm run build:site
```

Tests never need a real game file. `test/fixture.mjs` builds small archives in the same layout Studio uses.

## License

MIT. Not affiliated with or endorsed by Roblox Corporation. "Roblox" is a trademark of Roblox Corporation.
