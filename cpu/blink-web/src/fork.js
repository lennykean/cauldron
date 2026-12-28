// An experiment: fork() for an emulated program.
//
// Everything that makes up the guest is in wasm memory, including its registers.
// A copy of the memory is therefore a copy of the process. In Cauldron the copy
// would go to a new worker. Here there is only one worker, so the child runs
// first, until it exits. Then the parent gets its memory back and continues.
// That is enough for shell scripts and pipes, but not for programs where parent
// and child wait for each other.
addToLibrary({
  $FORKS: { nextPid: 100, count: 0, copyMs: 0 },
  cauldron_new_pid__deps: ['$FORKS'],
  cauldron_new_pid: () => FORKS.nextPid++,

  // Runs the child and returns its status, in the format of wait().
  cauldron_run_child__deps: ['$FORKS', '$FS', '$stackSave', '$stackRestore', 'RunForkedChild'],
  cauldron_run_child: () => {
    const t0 = performance.now();
    const memory = HEAPU8.slice();
    const t1 = performance.now();
    const stack = stackSave();
    const { streams, currentPath } = FS;
    FS.streams = [];
    streams.forEach((s, fd) => { if (s) FS.dupStream(s, fd); });
    let status;
    try {
      _RunForkedChild();
    } catch (e) {
      if (e?.childStatus === undefined) throw e;
      status = e.childStatus;
    }
    for (const s of FS.streams) if (s) FS.close(s);
    FS.streams = streams;
    FS.currentPath = currentPath;
    const t2 = performance.now();
    HEAPU8.set(memory);
    HEAPU8.fill(0, memory.length);
    stackRestore(stack);
    FORKS.count++;
    FORKS.copyMs += t1 - t0 + performance.now() - t2;
    Module['forks'] = FORKS;
    return status;
  },
  cauldron_exit_child: (status) => { throw { childStatus: status }; },
});
