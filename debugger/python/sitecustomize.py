# Comes first in each Python program that somebody debugs: PYTHONPATH has this folder, and Python runs a module with
# this name before the program. It lets pydevd listen on a port, tells the debugger in the page which one, and waits
# until the debugger lets the program go on.
#
# CAULDRON_DEBUG says how, as JSON:
#   pipe      a FIFO where each program writes one line about itself
#   opener    the number of the process that started this one, if that is debugged as well
#   children  whether to debug the Python programs that this one starts, too
#   running   the program has started without a debugger, and goes on while one connects. attach.py brings this file
#             into it, under another name
#
# It has to run in old versions of Python, and it has to be quick when there is nothing to do.

import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
VARIABLE = "CAULDRON_DEBUG"


def start(options):
    import json

    is_running = options.pop("running", False)

    # Without a reader, this fails at once. Then the debugger is gone.
    try:
        pipe = os.open(options["pipe"], os.O_WRONLY | os.O_NONBLOCK)
    except OSError:
        os.environ.pop(VARIABLE, None)
        return

    debugpy = load()
    pid = os.getpid()
    port = listen(debugpy, pid)
    hello = {"pipe": options["pipe"], "pid": pid, "opener": options.get("opener"), "port": port}
    os.write(pipe, (json.dumps(hello) + "\n").encode())
    os.close(pipe)

    if options.get("children", True):
        follow(dict(options, opener=pid))
    else:
        os.environ.pop(VARIABLE, None)
    if not is_running:
        debugpy.wait_for_client()


def listen(debugpy, pid):
    # It can only be called once. Somebody can disconnect the debugger, and connect another one later.
    owner, port = getattr(debugpy, "cauldron_port", (None, None))
    if owner != pid:
        # Programs that this one starts come here on their own. pydevd would change their arguments.
        debugpy.configure(subProcess=False)
        port = debugpy.listen(("127.0.0.1", 0), in_process_debug_adapter=True)[1]
        debugpy.cauldron_port = (pid, port)
    return port


def follow(options):
    """For a program that only starts others, such as `uvicorn --reload`: the next one has a debugger."""
    import json

    os.environ[VARIABLE] = json.dumps(options)
    others = [path for path in os.environ.get("PYTHONPATH", "").split(os.pathsep) if path and path != HERE]
    os.environ["PYTHONPATH"] = os.pathsep.join([HERE] + others)
    follow_forks(options)


def load():
    # It would write a warning for each program: the modules that are part of Python itself have no files to stop in.
    name = "PYDEVD_DISABLE_FILE_VALIDATION"
    before = os.environ.get(name)
    os.environ[name] = "1"
    sys.path.insert(0, HERE)
    try:
        import debugpy
        import debugpy.server.api  # noqa: F401, which would wait until somebody uses it
    finally:
        sys.path.remove(HERE)
        if before is None:
            del os.environ[name]
        else:
            os.environ[name] = before
    return debugpy


def follow_forks(options):
    """A process that comes from a fork, as those of gunicorn, does not run this file again."""
    fork = getattr(os, "fork", None)
    if hasattr(fork, "options"):
        # This process comes from a fork itself.
        fork.options = options
    if fork is None or hasattr(fork, "options"):
        return

    def fork_and_start():
        pid = fork()
        if pid == 0:
            forget_debugger()
            start(fork_and_start.options)
        return pid

    fork_and_start.options = options
    os.fork = fork_and_start


def forget_debugger():
    """The debugger of the other process has not come along: a fork only has one thread."""
    if "pydevd" not in sys.modules:
        return
    import pydevd
    from _pydevd_bundle import pydevd_constants
    from debugpy.server import api

    pydevd_constants.after_fork()
    pydevd.settrace_forked(setup_tracing=False)
    api.listen.called = False


def give_way():
    """Runs the module that Python would have taken without this one."""
    this = sys.modules.pop(__name__, None)
    sys.path[:] = [path for path in sys.path if path != HERE]
    try:
        import sitecustomize  # noqa: F401
    except ImportError as error:
        if getattr(error, "name", None) not in (None, "sitecustomize"):
            raise
    finally:
        # Python takes it out of there after the import.
        sys.modules.setdefault(__name__, this)


def main():
    text = os.environ.get(VARIABLE)
    if text:
        try:
            import json

            start(json.loads(text))
        except Exception as error:
            sys.stderr.write("The debugger could not start: %s\n" % error)
    give_way()


if __name__ == "sitecustomize":
    main()
