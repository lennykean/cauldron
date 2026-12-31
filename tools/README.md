# Shared build and test tools

To build Cauldron and open the editor locally, start with [the development guide](../docs/development/README.md). This directory contains the scripts behind those steps and the shared utilities for [component](../docs/development/components.md) tests.

For the commands below, start at the repository root and load the build environment with `. tools/env.sh`. The TypeScript utilities run directly on Node.js 24.2 or later on your computer. Use Node.js 25 or later for `tools/try.sh`.

| Script | Purpose |
|---|---|
| [`try.sh`](try.sh) | Build the project, start the development server and open the editor. |
| [`setup.ts`](setup.ts) | Download missing compilers to `.cache`. |
| [`env.sh`](env.sh) | Put the project's compilers first in `PATH` and select its Docker context. |
| [`vm.sh`](vm.sh) | Create the Docker virtual machine and registry mirror on a Mac. |
| [`build.sh`](build.sh) | Run setup and build the site, the native bridge and the extension. |
| [`package-bridge.mjs`](package-bridge.mjs) | Verify the four [Bridge installers](../bridge/README.md) and write their manifest. Set `CAULDRON_BRIDGE_INSTALLERS` for [web and Chrome releases](pages/README.md). |
| [`package-extension.ts`](package-extension.ts) | Pack `extension/dist/chrome-mv3` into `editor/dist/web/cauldron-extension.zip` using the extension's installed packages. Runs last in `build.sh`. |
| [`check.sh`](check.sh) | Run builds and quick tests. For example, `tools/check.sh desktop` writes logs under `.work/check/`. |
| [`types.ts`](types.ts) | Check TypeScript in components that read a changed file. `land.sh` runs this check. |
| [`worktree.sh`](worktree.sh), [`land.sh`](land.sh) | Create a separate working directory and integrate changes. See the instructions at the top of each script. |
| [`reuse.ts`](reuse.ts) | Share build results between worktrees. |
| [`limit.ts`](limit.ts) | Set time and memory limits for a test and its child processes. |
| [`chrome.ts`](chrome.ts) | Find Chrome for Testing or download it once for all worktrees. |
| [`cache.ts`](cache.ts) | Locate `.cache` in the main checkout. |

## Sharing builds between worktrees

The kernel, emulator, image store and engine builds call `reuse.ts`. It compares the contents of the build inputs. If another worktree has built the same inputs, it copies the result. If that build is in progress, it waits. `.cache/built` holds the last 40 results for each component. Set `REUSE=no` to build again.

For an incremental kernel build with fewer optimizations, use `kernel/build-kernel.sh quick`. In an earlier measurement, the quick build used 4 seconds of processor time and the full build used 25. Copying a cached build took about a second.

## Test time and memory limits

Use `limit.ts` to count a browser, test runner and server together. For example, `node tools/limit.ts --memory=1500 --time=60 node templates/check.ts` gives the template check 1,500 MB and 60 seconds. Substitute your script for `test/run.ts` in this command.

```sh
node tools/limit.ts --memory=1500 --time=60 node test/run.ts
```

A TypeScript test can apply the limit to itself or start another program with its own limit.

```ts
import { limitThisScript, startLimited } from '../../tools/limit.ts';

limitThisScript({ megabytes: 1500, seconds: 60 }); // starts this script again, with a limit

const { child, ended, stop } = startLimited(program, args, { megabytes: 1500, stdio: 'inherit' });
const { status, reason, peakMegabytes } = await ended;
```

The wrapper returns 124 when it stops a command for a timeout. On macOS and Linux it returns 137 when it stops a command for memory use. A child can also return either code itself. Check the wrapper's stop message on standard error or inspect `reason` from `await ended` for `time` or `memory`. On Windows the job object enforces the memory limit, and the wrapper passes through the program's exit code without a separate memory status or reason.

The wrapper stops child processes when the program or the wrapper exits.

### Sharing a test computer

Without `.cache/places`, tests start immediately. To limit simultaneous runs, set the number of places for all tests and for large tests. For example, `echo "5 2" > .cache/places` in the main checkout replaces the shared setting with five places in total. At most two of those can go to runs with a time limit over 15 minutes or a memory limit of 5 GB (5,000 MB) or more. Other runs wait for a place. Waiting time does not count toward the timeout.

### Memory accounting

Windows uses a job object to enforce the limit. On macOS and Linux, the wrapper checks at least twice a second and stops programs that exceed the limit. Memory use can briefly go over the limit between checks.

On macOS, [`limit.pl`](limit.pl) counts compressed memory as Activity Monitor does. In one observation, `ps` showed only 40 MB for an idle program holding 300 MB. On a busy Mac, `ps` also stalled for ten seconds or more.

Run `node --test tools/test/limit.test.ts` to check the wrapper. Earlier tests covered macOS and a Linux container. The Windows script [`limit.ps1`](limit.ps1) comes from `core/`. Peak memory reporting on Windows was unverified when added.
