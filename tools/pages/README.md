# Cauldron on GitHub Pages

The [Pages packager](package.mjs) turns a [development build](../../docs/development/README.md) into a static site. For a release, build the site and extension ZIP together from one clean checkout. For an existing archive, see [Installation](../../docs/installation/README.md#from-a-pages-archive).

Use a dedicated HTTPS origin. Paths on one origin share browser storage, locks and trust. A root installation controls the whole origin. A GitHub Pages site under a repository path registers a service worker only under its own directory.

## Release

The [Release workflow](../../.github/workflows/release.yml) builds, packs and publishes the site after each merge into `main`, once Pages is on. The steps below are for a release by hand.

Install the [Publish Pages workflow](../../.github/workflows/pages.yml) on the destination repository's default branch. Select **GitHub Actions** under **Settings** > **Pages**. The [release script](../deploy-pages.sh) needs Python 3, an existing release tag and a GitHub CLI login with permission to upload assets and run workflows.

1. Prepare [the Bridge installers](../../bridge/README.md) in a directory outside both builds. Use all four files for macOS, Windows x64, Linux x64 and Linux arm64. A staged directory with a verified `installers.json` also works. Paths are absolute or relative to the repository root.
2. From a clean checkout, build the [editor](../../editor/README.md) and extension together. Choose a new output directory with an existing parent. The ZIP check requires `unzip`.

   ```sh
   . tools/env.sh
   CAULDRON_BRIDGE_INSTALLERS=/path/to/installers tools/build.sh
   mkdir -p .work
   node tools/pages/package.mjs .work/pages --require-bridge --zip editor/dist/web/cauldron-extension.zip
   ```

   The packager and deployment workflow validate the ZIP's root Manifest V3 `manifest.json` and check for a background worker, side panel, offscreen page, editor and runtime entry points. They compare the Bridge installers, installer manifest and browser client byte for byte with the site. These checks cannot establish whether the other files came from the same build. The packager excludes source maps and hidden build files. The 1,000,000,000-byte limit includes the ZIP.
3. Open a [local preview](#local-previews) of the package in a fresh profile. Use a disposable environment for all deployment checks.
4. Run `tools/deploy-pages.sh OWNER/REPOSITORY RELEASE_TAG` from the repository root. This packages the completed builds again, uploads `cauldron-pages.tar.gz` and requests deployment. To retry an existing upload, run **Publish Pages** with the same tag. If deploying manually, publish the contents of the output directory together, including `.nojekyll`. Keep the trailing slash at `/` or `/cauldron/`.
5. Check `./bridge/installers.json`, `./cauldron-extension.zip`, a fresh visit, a refresh with `?project=NAME` and `./everything.html`. The page may reload once on first use. Verify `crossOriginIsolated === true` and `SharedArrayBuffer` in the browser console. Check the service worker scope and the editor and runtime workers. Repeat the deployment with an editor tab open to check updates.

To create the same archive locally without uploading, run `python3 -I tools/pages/archive.py .work/pages .work/cauldron-pages.tar.gz` after step 2. Use a new archive path outside the site. The [archive script](archive.py) sorts entries, fixes permissions, zeros IDs and timestamps, and omits owner names and extended attributes. File contents, including the extension ZIP, stay unchanged.

### Startup and updates

The [service worker](isolate.js) adds `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: credentialless` to responses in scope so workers can share memory. It revalidates files and keeps no offline cache. Both entry pages retain the editor's build checks. If [startup](start.js) reports that service workers are unavailable, enable them and select **Reload**.

An update takes control of existing tabs without automatically reloading them. A tab may need a manual reload if a release removed assets. Reloading the [engine owner's tab](../../editor/README.md#engine-ownership-across-tabs) interrupts programs in other tabs too. Save changes in every tab, choose [Suspend](../../docs/using/saving.md#suspending-and-resuming) and wait for **Suspended**. If the checkpoint fails, keep the tabs open and postpone the reload. A changed runtime can prevent resumption.

Use the same profile, address and port after reloading. Select **Resume** if prompted. Clearing site data deletes local work. When moving to a [new site](../../docs/using/saving.md#moving-work-between-installations), keep the original site data, download a [backup](../../docs/using/saving.md#downloading-a-backup) and copy protected Cauldron Home files separately. A password alone cannot transfer them.

## Local previews

From the repository root, run `node server/serve.ts .work/pages --port 8100 --no-bridge` and open the printed address. Stop the server with Ctrl+C. The package keeps its [static host limits](#static-host-limits) here. To serve the ordinary build from `editor/dist/web`, use `node server/serve.ts`.

Ordinary development builds omit installers and clear old copies. Package a site without downloads with `node tools/pages/package.mjs .work/preview`. If you supply a ZIP, use the one built alongside the site. The packager checks selected entries and matching Bridge files. Without installers, it skips the byte comparison for `machine/bridge-client.wasm`. A partial installer set always fails. Rebuild the ZIP whenever you add, update or remove installers. Keep `CAULDRON_BRIDGE_INSTALLERS` set for separate page, Chrome and ZIP builds.

## Static host limits

The static marker disables server probes, automatic bridge discovery and wildcard preview addresses. [Preview](../../docs/using/networking.md#open-preview) needs a connected bridge with the published port open on this computer for this container.

Webviews use the editor's sandbox with an opaque content origin. Views that require their own hostname or origin storage may fail. Never serve preview apps or unsandboxed extension content on the editor origin.

Pages has no registry or Git proxy, development proxy, disk probe or cache reset endpoint. The packager disables the generated workers' literal Git and registry proxy paths. Check those paths when changing the worker builds.

With [cauldron-bridge](../../docs/installation/bridge.md) connected, Cauldron can search for images, pull and push them, and sign in to external HTTPS registries. Without it, bundled images and registries published by containers remain available. The [browser extension](../../docs/installation/extension.md) can reach registries directly. The [full local server](../../server/README.md) provides registry and Git proxies and wildcard preview addresses.
