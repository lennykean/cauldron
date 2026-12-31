# Linux Test Project

The [Linux Test Project](https://github.com/linux-test-project/ltp) (LTP) supplies system call and POSIX conformance tests. Cauldron runs the programs against [Baba Yaga](../../docs/how-it-works/kernel.md), Cauldron's Linux compatibility layer, and compares them with results from a default Docker container. See the [Linux call table](../../docs/linux-calls.md) for the status of individual calls.

The comparison uses the arm64 image of release 20260930. On the arm64 Docker VM, an amd64 image would test QEMU's handling of calls too.

## Run a comparison

Follow the [build setup](../../docs/development/README.md) and [test prerequisites](../README.md#run-tests). The runner selects the `colima-cauldron` Docker context even on Linux. The arm64 [LTP image](Dockerfile) needs the registry mirror at `127.0.0.1:5001` and downloads the LTP release from GitHub.

To check that Cauldron can create a child process, try the `fork01` test. Run it from the repository root after loading the toolchain.

```sh
. tools/env.sh
node tests/run.ts ltp/fork/fork01
```

The [recorded result](expected.txt) is `pass` with two checks. Both must pass in Cauldron.

| To do this | Run from the repository root |
|---|---|
| Run the quick selection | `node tests/run.ts ltp --quick` |
| Repeat the single fork test | `node tests/run.ts ltp/fork/fork01` |
| Test fork and clone | `node tests/run.ts ltp/fork/ ltp/clone/` |
| Run the Sockets group from `groups.ts` | `node tests/run.ts ltp/Sockets` |
| Run a group with spaces in its name | `node tests/run.ts "ltp/Pipes and events"` |
| Test POSIX thread creation | `node tests/run.ts ltp/posix/pthread_create` |
| Run all cases that pass in Docker | `node tests/run.ts ltp` |
| Include Docker failures and compare how they fail | `node tests/run.ts ltp/kcmp/ --all` |
| Find the first calls that differ from Docker | `node tests/run.ts ltp/fork/fork01 --calls` |
| Print instructions to run the case in Docker | `node tests/run.ts ltp/fork/fork01 --show` |
| Check the quick selection in Docker | `node tests/run.ts ltp --quick --on docker` |

By default, the [suite](../src/ltp.ts) selects cases marked `pass` in `expected.txt`. Add `--quick` to restrict the selection to [the quick list](quick.txt). A passing result must include at least as many successful checks as the recording. With `--all`, a test that failed in Docker must end the same way with the same message after removing numbers. Programs can depend on the exact error. Cases marked `new`, `omitted` or `unknown` stay skipped.

### Find a test

`testcases/kernel/syscalls/fork/fork01.c` becomes `ltp/fork/fork01`. Other LTP lists use `ltp/mm`, `ltp/fs`, `ltp/pty`, `ltp/sched`, `ltp/nptl` and `ltp/math`. POSIX conformance tests use `ltp/posix/CALL`.

| File | Purpose |
|---|---|
| [`Dockerfile`](Dockerfile), [`collect.sh`](collect.sh) | Build the image from release 20260930. |
| [`run.c`](run.c) | Run as process 1 in each container, start one test and wait for it. |
| [`kernel-config`](kernel-config) | Supply the VM kernel options that LTP checks. |
| [`expected.txt`](expected.txt) | Record the expected behavior in Docker. |
| [`quick.txt`](quick.txt) | Select and order the tests for `--quick`. |
| [`groups.ts`](groups.ts) | Group calls for filters and the [local test report](../README.md#run-tests). |
| [`update-list.ts`](update-list.ts), [`record.ts`](record.ts) | Update the test list and record [reference results](#recording) after changing the image. |

## What a test needs before its first check

Check where a failing test stopped. Some tests depend on several other system calls before reaching the one in their name.

POSIX tests run without the LTP library. They print a line and return 0 for passed, 1 for failed, 2 for unresolved, or 4 or 5 for “cannot say”.

LTP's old library (about 170 tests, including `rt_sigprocmask/rt_sigprocmask01`) runs in a single process. It writes lines like `NAME  1  TPASS  :  text` to standard output.

LTP's new library (`lib/tst_test.c`, nearly all other tests) starts a separate test process. Missing support for shared memory or signals can cause TBROK before the first check. The library follows these steps.

1. **Shared memory.** `openat("/dev/shm/ltp_NAME_PID", O_RDWR|O_CREAT|O_EXCL, 0600)`, `fchmodat`, `ftruncate(4096)`, `mmap(4096, PROT_READ|PROT_WRITE, MAP_SHARED)`, `close`, and `unlinkat` while it is still mapped. The library uses the temporary folder if `/dev/shm` does not exist. Processes count results atomically in the same page, which must stay shared after `fork`.
2. **Files in `/proc`.** `/proc/meminfo` with `MemAvailable` and `SwapFree`. `/proc/self/oom_score_adj` and `/proc/PID/oom_score_adj` may be missing. If they exist, writing `-1000` has to fail with EACCES, as in Docker, and `capget` has to work. Writing `0` has to work.
3. `uname`, and `/opt/ltp/kernel-config` for tests that look at the kernel's options.
4. **Signals and a timer.** `rt_sigaction` for SIGALRM, SIGUSR1, SIGINT and SIGTERM with SA_RESTART, and `setitimer(ITIMER_REAL)` let the library end tests that hang.
5. `clone(CLONE_CHILD_CLEARTID|CLONE_CHILD_SETTID|SIGCHLD)`, which is `fork`, and `wait4(pid)` in the first process.
6. The new process calls `setpgid(0, 0)`, `getppid` (1 means that the parent has ended, and the test stops), and `kill(parent, SIGUSR1)` before and after each function of the test.
7. This signal interrupts `wait4` in the parent. Its handler calls `setitimer`, and after `rt_sigreturn` `wait4` has to start again, and still return how the child ended.
8. At the end, `wait4(-1)` gives ECHILD in the test's process, `kill(-pid, SIGKILL)` ends what the test left behind, then `msync`, `munmap` and `exit_group`.

### Common dependencies

Both libraries create temporary folders with `mkdirat`, `fchownat(-1, gid)`, `fchmodat`, `getcwd`, `chdir` and `statfs`. Cleanup uses `openat(O_DIRECTORY|O_NOFOLLOW)`, `fstat`, `fcntl(F_GETFL)` and `F_SETFD`, `getdents64`, `openat` with ENOTDIR for each file, `newfstatat(AT_SYMLINK_NOFOLLOW)` and `unlinkat` with and without AT_REMOVEDIR.

Tests with several processes wait for one another using `futex` in the shared page, with a time limit and without FUTEX_PRIVATE_FLAG. Some read `/proc/PID/stat` to see if another process sleeps.

Before `main`, glibc uses `brk`, `mmap` (including PROT_NONE to reserve space and MAP_FIXED over parts of it), `faccessat`, `openat`, `read`, `fstat`, `close`, `munmap`, `mprotect`, `set_tid_address`, `set_robust_list`, `rseq` (may fail), `prlimit64` and `getrandom`. For threads it tries `clone3`, which returned ENOSYS in the default container, then `clone`.

The new library refuses to run as process 1. The `run` wrapper takes that role and adds `fork`, `dup3`, `setpgid`, `execve` and `wait4(-1)`.

## What a default container refuses

Docker's seccomp profile can reject a system call before Linux checks its arguments. The error matters to the caller. For example, the [Linux call table](../../docs/linux-calls.md) lists `EPERM` for `keyctl` and `ENOSYS` for `clone3`. The latter lets a C library fall back to `clone`.

To check a refusal, run `node tests/run.ts ltp/keyctl/keyctl01 --all`. The [Docker expectation](expected.txt) for this case is a failed check with `EPERM`. A matching failure in Cauldron passes the comparison. Add `--on docker` to check whether the local Docker setup still matches the recording.

Check the exact arguments, mounted file systems and VM settings when investigating a difference. For example, `keyctl/keyctl02` tries to write under `/proc/sys`, where a read-only mount can produce `EROFS` before the test reaches its main check.

## Recording

These commands update the reference data from Docker after an image change. Review the diff in `expected.txt`. Filters such as `ltp/pipe/` discard the selected earlier runs from the shared log and start over.

| To do this | Run from the repository root |
|---|---|
| Add newly discovered tests and drop missing ones | `node tests/ltp/update-list.ts` |
| Run every case without a recording once | `node tests/ltp/record.ts --once` |
| Repeat until each case has three runs or two failures | `node tests/ltp/record.ts` |
| Discard previous results and record only the selected groups again | `node tests/ltp/record.ts ltp/pipe/ ltp/splice/` |

The recorder runs up to 40 tests in sequence per container. The default uses one container at a time with one CPU, 64 CPU shares, 2 GB of memory and a 500-process limit. Use `--jobs` and `--cpus` to increase concurrency on an idle VM, or `--alone` for separate containers. Each run goes straight into `.cache/tests/ltp-runs.jsonl`, so you can interrupt recording.

For consistent results, the recorder normally stops after three passes, two failures, two broken runs, two timeouts or one skip. If results differ it collects three runs in individual containers and uses only those.

| In `expected.txt` | Meaning |
|---|---|
| `pass` | Runs by default. If the count of passed checks varied across passing runs, the recording requires 1. |
| `fail`, `broken` | A check failed (TFAIL) or the test could not continue (TBROK). Many require permissions or devices absent in a default container. |
| `skipped` | The test reports that it cannot run here (TCONF). |
| `unknown` | No reliable expected result. The line gives the reason. |
| `omitted` | Stress tests, tests requiring more than 500 processes and POSIX tests taking more than 10 seconds. |

To investigate `unknown` results, read the reason in `expected.txt`. Retry timing tests on an idle computer. A test that reports “Kernel is already tainted” needs a clean test VM.

Use this command to repeat the affected cases. Check that `unknown` entries remain before running it. Without filters, `record.ts` selects the full list except for omitted cases.

```
node tests/ltp/record.ts $(awk '$2 == "unknown" { print "ltp/" $1 }' tests/ltp/expected.txt)
```

### Coverage limits

- `pipe/pipe15` makes as many pipes as `/proc/sys/fs/pipe-user-pages-soft` permits. Check that setting when comparing results from different hosts.
- `LTP_RUNTIME_MUL=0.05` shortens workloads lasting minutes to seconds. `update-list.ts` also shortens `growfiles` and `rwtest`.
- In Cauldron, `LTP_TIMEOUT_MUL` increases LTP's timeouts tenfold. The runner applies another limit.
- The test container lacks `mkfs`, `useradd` and block devices. Tests requiring them break in Docker too.
- The default container lacks loop devices, so tests that require them cannot run. This leaves gaps for `getdents`, `renameat`, `utimensat`, `utimes`, `sync` and `syncfs`, with little coverage of `rename`. See the guest programs for [folders](../guest/folders.c), [renames](../guest/renames.c), [times](../guest/times.c) and [file sizes](../guest/file_sizes.c).
- In this release, the tests from `runtest/ipc` moved to `syscalls` and `syscalls-ipc`.
