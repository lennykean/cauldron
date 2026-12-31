# Cauldron tests

[Development](../docs/development/README.md) / [Source guide](../docs/development/components.md)

If a command gives a different result in Cauldron than it does in Docker, the [Linux compatibility suites](#linux-compatibility-suites) compare program output and system calls. If the problem involves the editor, a [browser story](#browser-stories) repeats the user’s actions in Chrome.

The compatibility tests can run Cauldron's runtime in Chromium or host it outside the browser under Node.js on your computer. In both cases the Linux program comes from the image.

## Run tests

Start in the repository root with the [development toolchain](../docs/development/README.md#build-requirements). For Node.js and Chromium, follow the [runtime build instructions](../machine/README.md) for `npm ci` in `machine/` and the kernel and emulator builds. The runner warns if either binary is older than its sources.

The compatibility suites use the project's arm64 Docker VM. On an arm64 Mac, [`tools/vm.sh`](../tools/vm.sh) starts the VM and registry mirror. On Linux, the `cauldron` context used for building is insufficient. Check these test prerequisites before the first comparison.

- The [image loader](src/images.ts) sets `DOCKER_CONTEXT=colima-cauldron` on every platform. Check `docker --context colima-cauldron version` for both client and server versions.
- The [guest compiler](src/guest-programs.ts) runs Linux arm64 containers even for amd64 targets. Docker must be able to run those containers and bind mount the test sources and output directory.
- The [guest](guest/Dockerfile) and [LTP](ltp/Dockerfile) image builds require a Docker Hub mirror at `127.0.0.1:5001` as seen by Docker. The loader reads `CAULDRON_MIRROR` for direct Hub pulls, defaulting to that address. Setting it does not change the addresses in the Dockerfiles.

For a first comparison, run `node tests/run.ts guest/arm64-static/signals/nested` after sourcing `tools/env.sh`. This selects the [nested signal test](guest/signals.c). Check its verdict and the path to the results file. Add `--chromium` to repeat it in a Chromium page. This exercises the [runtime](../docs/how-it-works/programs.md) independently of the editor.

By default, `node tests/run.ts` covers arm64 guest programs, image commands and the quick subset of the Linux Test Project (LTP). Use `node tests/run.ts ltp` for the full passing LTP set. Add `--list` to check a selection before running it.

Load the toolchain with `. tools/env.sh` before running tests. The default runtime runs under Node.js on your computer. The test programs run inside Cauldron containers.

| To do this | Run from the repository root |
|---|---|
| Run the default arm64 selection | `node tests/run.ts` |
| Select cases containing `signals` | `node tests/run.ts signals` |
| Run statically linked arm64 guest programs | `node tests/run.ts guest/arm64-static` |
| Run one test | `node tests/run.ts guest/arm64-static/signals/nested` |
| Run the quick selection | `node tests/run.ts --quick` |
| Time the first useful response in Chromium | `node tests/run.ts first-answers --chromium` |
| Run the two simplest commands in each image | `node tests/run.ts images/ --first 2` |
| Test signals in Chromium | `node tests/run.ts signals --chromium` |
| Use disk-backed files for file tests | `node tests/run.ts files --on disk` |
| Check signal tests in Docker | `node tests/run.ts signals --on docker` |
| Test the emulator with a small JavaScript kernel | `node tests/run.ts signals --on mock` |
| Save and restore the runtime during each signal test | `node tests/run.ts signals --rewind 1` |
| Release process memory whenever a process waits | `node tests/run.ts resting --asleep` |
| Compare the two most recent runs | `node tests/run.ts --compare last-1 last` |
| Try the same command in Docker and Cauldron | `node tests/run.ts --try -- alpine sh -c 'ls -l /proc/self/fd'` |

Each comparison writes a JSON file to `.work/results` in the main worktree as it runs. A zero exit code allows skipped cases, so check how many ran.

Run `node tests/run.ts --status` to write a local report to `tests/STATUS.md` in the current checkout. The [report generator](src/status.ts) combines recent results from the branch and its commits. Check the dates and commits in the report. See [Reading the compatibility results](summary.md) for how to interpret the counts.

`--compare` fails when a passing test breaks. If a program with passing tests breaks before it reports any of them, the comparison lists the program once. A skipped test in the same program cannot hide that failure.

The [shared queue](src/slots.ts) allows up to three Docker containers, one compiler and five Cauldron runtimes across worktrees. Runs with more than 30 cases leave one container slot and two runtime slots available for shorter runs.

On `node`, `disk` and `chromium`, the runner normally reuses a runtime across containers and replaces it if a program hangs or the kernel breaks. Try `--fresh` to start a new one for each container. If that changes the result, investigate state left by previous cases.

## Linux compatibility suites

| Suite | Coverage | Comparison |
|---|---|---|
| [Guest programs](#guest-programs) (`guest`) | Small C programs grouped by topic, typically 5 to 20 tests each | Output, line by line |
| [Image commands](#commands-in-docker-images) (`images`) | Python, Node, nginx, Postgres and other images | Output and exit code |
| [Linux Test Project](ltp/README.md) (`ltp`) | Linux system calls and POSIX conformance | Verdict and number of checks passed in Docker |

## Commands in Docker images

Each file under `images/` describes commands to run inside an image and compare with Docker, from simple to complex. This example shows how to define Python checks in `images/IMAGE.ts`.

```ts
commands(['python', 'python-debian'], {
  // A list runs without a shell.
  version: ['python3', '--version'],
  // The file images/python/json.py is in the current folder then, which is /tmp.
  json: 'python3 json.py',
  input: { run: 'cat', input: 'text', env: ['A=1'], user: '1000' },
  // In a terminal.
  shell: { run: ['sh'], typing: [{ after: '# ', type: 'exit\n' }] },
  // Its time appears in the report.
  start: { benchmark: 'Starts Python', run: 'python3 -c pass' },
}),
```

[src/commands.ts](src/commands.ts) explains the fields. The expected Docker output lives in `images/expected/IMAGE.txt`.

To see how the runner would execute the JSON example in Docker, run `node tests/run.ts images/python/json --show` from the repository root.

Update expected results only after changing the test. Check the selection with `node tests/run.ts images/python/ --list`. To replace the expected Python results with a fresh Docker recording, run `node tests/run.ts images/python/ --record` and review the diff.

- **Recording.** `--record` updates the expected files. The [recorder](src/image-commands.ts) compares three runs for a new arm64 case, retrying without the timing wrapper if needed. It limits one run to 30% of a single CPU, or 60% if the first run took at least 5 seconds. A difference rejects the recording. Leave out variable details such as process numbers.
- **Changed commands.** The runner skips a case if the hash of its command, files or input no longer matches the recording. Record the new baseline and review the diff.
- **Wait for a result.** Use `until COMMAND; do sleep 0.05; done` to poll for readiness. A fixed `sleep 1` can fail on slower hosts. The default timeout is 20 seconds plus a minute per second measured in Docker, capped at five minutes. A case can set its own `limit`.
- **Timing.** Compare [run times](#compare-run-times) in Chromium on an idle host. Check the reported CPU time as well as elapsed time in Node.
- **Recorded times.** The timing wrapper excludes container startup. The recorder keeps the shortest time for matching output. To reset that minimum, remove only the case being measured from the expected file before recording it again.
- **Custom images.** Add `images/NAME.Dockerfile` and use `NAME` as the image. Keep folders it copies under `images/`. The command must run without internet access.
- **amd64.** The corresponding `images-amd64/IMAGE/WHAT` case uses the arm64 result and timing by default. In the arm64 VM, QEMU emulates amd64. Record genuine differences such as `uname -m` and check `images/expected/IMAGE-amd64.txt` for QEMU errors.

### Compare run times

With `--speed`, the [runner](src/speed.ts) alternates between Docker and Chromium for four rounds per case. The first Chromium run uses a new browser.

| To do this | Run from the repository root |
|---|---|
| Time all image benchmarks | `node tests/run.ts --speed images/` |
| Time startup to the first useful response | `node tests/run.ts --speed first-answers` |

The runner prints times but skips storage when the one-minute load average exceeds half the available parallelism. Otherwise it records the measurements in `speed.json` for the local report. Times in the expected files may come from different days.

What a case measures is its `benchmark` text. `firstAnswers` in `images/index.ts` names the case that comes closest to the first useful answer of each image.

## Guest programs

`guest/TOPIC.c` prints facts as text. [guest/test.h](guest/test.h) explains the rules. This example checks whether a file descriptor remains writable after `unlink` and whether the same name still opens a file.

```c
#include "test.h"

TEST(unlinked) {
    int fd = MUST(open("file", O_RDWR | O_CREAT, 0644));
    SHOW(unlink("file"));
    SHOW(write(fd, "still here", 10));
    SHOW(open("file", O_RDONLY));
    close(fd);
}
```

After a change, `node tests/run.ts TOPIC --record` compiles the program and runs it in Docker three times. The [recorder](src/guest.ts) repeats the odd and even cases separately to check that no case depends on its predecessor. It stores matching output in `guest/expected` and rejects inconsistent results.

The six default builds pair `arm64` and `amd64` with `static` (musl), `musl` and `glibc` (both with a dynamic loader). `expected/TOPIC.txt` records the first variant, usually `arm64-static`. `expected/TOPIC.VARIANT.txt` contains only the differences for another variant.

In the project's arm64 VM, Linux runs arm64 programs directly. QEMU translates amd64 system calls and can change their behavior. Check each `amd64` file for genuine architecture differences. Mark any QEMU errors at the top of the program with a comment such as `// wrong in qemu: no_zombies process_1`. The runner skips those cases on Docker under QEMU and uses the arm64 expectations for the amd64 interpreter in Cauldron.

Other supported comments include `// limit: 60` (seconds), `// user: 1000`, `// terminal: yes`, `// only: glibc` and `// flags: -lrt`.

- Run a single program with `node tests/run.ts --try guest-arm64 /t/arm64-static/TOPIC`. The images `guest-arm64` and `guest-amd64` contain the programs in `/t/VARIANT/TOPIC`. The runtime CLI in `machine/cli.ts` finds the images in `.cache/rootfs`.
- [`net-pair.c`](guest/net-pair.c) runs a server and a client on a Docker network. `node tests/pair.ts` compares their Docker output with `guest/expected/net-pair.*.txt`. Add `--record` to update both recordings.

### Diagnose differences

`node tests/run.ts --causes` groups failures from the last run by common symptoms, largest group first. One missing [system call](../docs/linux-calls.md) can affect many tests.

`node tests/run.ts --calls guest/arm64-static/TOPIC/TEST` compares traces from Docker and Cauldron and shows the first calls that differ. Process names follow the process tree. For example, P1.2 is P1's second child. To trace a command, run `node tests/run.ts --calls --try -- python python3 -c 'print(1)'`. Put `--` before the image name so the runner passes `-c` to the program. Use arm64 in the project VM because QEMU prevents `strace` from inspecting the emulated amd64 programs.

### Random system calls

`random_files`, `random_memory` and `random_events` make thousands of system calls in a repeatable sequence for each seed. They print a hash every 50 calls. If a hash differs, the runner repeats that seed on both sides and shows the calls before the first difference. Use `@trace` to replay a sequence by hand.

```
node tests/run.ts --try guest-arm64 /t/arm64-static/random_files @trace overlay 3
```

Use [random.h](guest/random.h) for a new test. Keep addresses, times and variable buffer capacities out of the result so repeated runs agree.

### Rewind during execution

Use `--rewind SEED` on `node`, `disk` or `chromium` to test the [runtime snapshot methods](../docs/machine.md#saving-and-restoring-machine-state). The [runner](src/rewinder.ts) saves and restores state while a program runs. Its output must still match. The seed selects waits and snapshots, but the program may reach a different point on each run. Repeat a failure a few times.

`going_back` tests pipes, threads and files and checks the bytes as it runs. `SCALE=5` extends those tests to five times their normal duration. When a timing test fails under `--rewind`, repeat it without the flag to check whether the interruptions affected its deadline.

### Idle process memory

An idle process can release its memory after a minute when its threads have returned their workers. See [worker and memory pools](../docs/machine.md#worker-and-memory-pools) and [`asleep.ts`](../machine/src/asleep.ts). With `--asleep`, a wait of 5 ms can trigger this path. The runner checks restored memory against a complete copy and reports how often processes slept.

`resting` covers locks, timers, shared memory, a debugger and a program whose file disappears while it sleeps. As with `--rewind`, timing tests can fail because the runner interrupts execution.

## Terminal sessions

Run `npm ci` in `tests/` for the headless terminal dependency. From the repository root, `node tests/screens.ts` types into shells, editors, pagers, `tmux` and language prompts. It resizes the terminal and compares each screen, including colors and cursor position, with a Docker recording.

**`--record` replaces the reference screens with a new Docker recording.**

| To do this | Run from the repository root |
|---|---|
| Compare all sessions | `node tests/screens.ts` |
| Compare only Vim and less | `node tests/screens.ts vim less` |
| Print each tmux screen in Cauldron without comparing | `node tests/screens.ts tmux --play` |
| Replace the tmux reference screens with a Docker recording | `node tests/screens.ts tmux --record` |

Use `--on=disk` for files on disk in Node.js and `--on=chromium` for a page. `--show` prints all screens. `--limit=20` sets a 20-second limit per screen.

[`screens/sessions.ts`](screens/sessions.ts) defines the sessions and `screens/expected` holds recorded screens. A step ends when the screen stops changing and all programs in the container are waiting. Use `until` for programs that sleep before showing something, `hide` for changing details such as process numbers, and `unordered` to sort lines below a chosen row, as for `top`.

`--record` tries up to four times. It writes the recording once two runs in a row agree and reports a failure if the screens keep changing.

## Data loss tests

`node tests/losses/run.ts --browser chrome` checks that confirmed writes survive interruptions. While programs save files, commit and call `fsync`, the runner closes or reloads the tab, crashes the page or kills the browser. It also interrupts startup. After each round, it checks the saved data against the [file and disk guarantees](../docs/machine.md#file-storage-and-write-durability).

- `BAD` marks a lost or damaged result that should have survived. The [editor test](losses/works/editor.ts) checks the file API's confirmation.
- `old` includes writes without a durability guarantee made at most one second before a crash or forced exit, or seven seconds before simulated power loss. A leftover `.git/index.lock` can occur on Linux too. A `stuck` result also appears under `old`.
- `--power` simulates power loss on macOS by copying the disk image holding the test browser profile. Data already written to the disk image counts as saved. The test allows 40 seconds for browser storage to settle on the first visit, so it does not cover the initial risk of losing the site record.
- `--full` temporarily exhausts browser storage each round. Use `--way killed` to force the same type of interruption every round or `--seed` to change the timing.
- A workload with no confirmed writes fails the test.

## Browser stories

The [story runner](story/run.ts) drives the editor in a test browser. To run one story, first build the page with `tools/build.sh` from the repository root. Then run `node tests/story/run.ts community` from the same directory. Pulling missing images requires registry access.

The [community story](story/community.ts) opens the [Gitea example](../examples/gitea-postgres/compose.yaml) for development. It starts a development container alongside Gitea and PostgreSQL, opens the setup form and checks database access separately. For installation, sign-in and creating a repository, follow the [hands-on walkthrough](../docs/using/compose.md#run-gitea-with-postgresql).

### Environments and services

| Command | Checks |
|---|---|
| `node tests/story/run.ts` | The [working day story](story/day.ts) clones a local test repository made from the [web app template](../templates/web-app), saves a change, checks Preview, stops at a breakpoint, runs tests, builds an image, commits, pushes to test Git and registry services and reopens the environment. |
| `node tests/story/run.ts community` | Checks the Gitea setup form without submitting it. The database container fetches `gitea:3000`. Running `check.sql` prints `42`. After reload, the story verifies the preview, file and stored row. |
| `node tests/story/run.ts typing` | Measures keyboard delays while Go compiles its standard library. Compare steps within a run because host load affects the result. |

[`node tests/story/gallery.ts`](story/gallery.ts) checks the live **Containers** > **Examples** list and requires GitHub access. It opens a fresh browser for each environment, checks the **Source** links, selects **Review** and verifies the repository, branch, folder and service images before **Run**. Pass `gitea`, `wordpress` or `pgadmin` to select environments and `--out FOLDER` to choose where screenshots go.

### Agent integration

The Claude Code stories (`agent`, `long`, `panel`, `editing`, `marks`, `socket`, `containers` via `node tests/story/run.ts <name>`) exercise offline tool calls, persistent sessions, inline edits/marks and Docker socket permissions. Prepare the test image with [registry.sh](story/agent/registry.sh) using `@anthropic-ai/claude-code-linux-arm64` (or `-musl` for Alpine) and the [stand-in model](agents/model.ts); `socket` uses a simulated agent and needs no image.

### Standalone story scripts

Individual scripts under `tests/story/` run independently of `run.ts` with their own disposable test data, covering storage recovery (`damage.ts`, `everything.ts`, `space.ts`, `room.ts`, `cache.ts`), environment lifecycle (`ending.ts`, `remove.ts`, `anonymous.ts`, `import-folder.ts`, `own-files.ts`), devcontainer/credential setup (`devcontainer.ts`, `wishes.ts`, `password.ts`), search (`search.ts`) and browser memory limits (`memory-limit.ts`). See each script's top comment for arguments.

### Read story results

`run.ts` prints its output directory and writes `story.json` after each step. Check `page.log`, screenshots and the recorded time and memory when available. Use `--out FOLDER` to keep runs separate. `--until` stops at a step name or number and excludes later steps from the run.

| Result | Meaning |
|---|---|
| `ok` | The step met its checks. |
| `workaround` | The runner intervened to continue. The step text records how. |
| `failed` | An error interrupted the step. For a connected editor the runner attempts to save container logs, thread, file and connection details in the step folder and collects later logs after a 10-second wait. |
| `not there yet` | An optional step reported a missing feature with `NotThereYet`. |
| `not tried` | An earlier required step did not complete. |

The runner exits unsuccessfully for `failed` or `not tried`. Only a step marked `optional: true` can throw `NotThereYet` without failing. The working day and `community` stories require every step.

### Add a browser story

Define a list of steps in a new file and register it in `run.ts`. [story.ts](story/story.ts) defines a step. [containers.ts](story/containers.ts) connects to the page's engine.

`node tests/story/docker.ts /tmp/page.sock` opens the page and lets the computer's `docker` command use containers in that test page. `run.ts`, `docker.ts` and `gallery.ts` accept `--page FOLDER` to use a build outside `editor/dist/web`.

`node tests/story/first-start.ts` measures elapsed and CPU time to the first response in a new container, after a restart and after a stop followed by a start. It runs Python's `http.server` (`app`), nginx (`web`), Redis (`redis`) and PostgreSQL (`db`) independently.
