#!/bin/sh
# From the root of any worktree after . tools/env.sh
# "$CAULDRON_MAIN/tools/remote.sh" seattle --team=NAME --memory=2200 --time=100 --result check/tools.log -- tools/check.sh tests:memory tools
# "$CAULDRON_MAIN/tools/remote.sh" seattle stop
# Use the spare only when it is open and Seattle is full.
# tools/remote.sh arroyo --small-job --team=NAME --memory=MB --time=SECONDS -- COMMAND
# A small job has no full build or browser with several projects.
set -eu
here=$(CDPATH= cd "$(dirname "$0")" && pwd)
. "$here/env.sh"
exec python3 -B "$here/runner/transport.py" "$@"
