# VSIX archives and extension files

When you install a [VS Code extension](../../docs/using/editor.md#installing-vs-code-extensions) from Open VSX or a VSIX file, the editor keeps the ZIP archive in the browser. It can read a manifest or icon without unpacking the rest. In one measurement, opening an archive with 10,000 files took 20 ms.

The [extension host](../../docs/how-it-works/workspace.md#vs-code-extension-host) also needs a directory in the container so programs it starts can read the extension's files. [`host/packs.ts`](../../node/host/packs.ts) uses this package for both reading and extraction.

This example reads a file and lists a directory straight from the archive, then extracts the extension into the container for programs that need a directory.

```ts
const pack = new Pack(inBlob(archive), inflate); // `inflate` must not wait, such as Node's inflateRawSync
pack.read('dist/extension.js'); // Uint8Array
pack.list('dist'); // Set { 'extension.js', ... }
await unpack(async () => pack, `${home}/.cauldron/extensions/a.b-1.0.0`, fs, unique);
```

[`pack.ts`](src/pack.ts) reads a blob synchronously in a worker. `openInPage` reads it asynchronously on the page. The archive reader accepts up to 50,000 entries, 2 GiB of uncompressed data and a 32 MiB file list. It rejects paths that escape the extension directory and files that exceed their declared sizes.

[`unpack.ts`](src/unpack.ts) reads adjacent entries together and batches writes where possible. It renames a temporary directory only after extraction finishes. Extensions can modify their own files, so each container gets a writable copy and an existing directory is left intact.

## Built-in VS Code extensions

[`build.ts`](build.ts) packages desktop extensions from VS Code for [built-in dependencies](../../editor/README.md#built-in-extension-dependencies). `index.json` lists their manifests. Files the page uses directly, such as icons and grammars, sit beside the archive. Manifest entries for `notebookRenderer` point to VS Code's web files. A second copy of the Mermaid renderer would add 20 MB.

The archive excludes extensions that provide logins (`contributes.authentication`), have trusted login access (`trustedExtensionAuthAccess` in VS Code's `product.json`) or require native components. The index records their names so the editor can explain a missing dependency.

After [setup](../../docs/development/README.md), run `npm run test:extension-packs` in `extension/` to check archive reading, extraction and packaging.
