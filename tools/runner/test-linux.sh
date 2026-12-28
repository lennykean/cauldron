#!/bin/bash
# Run the Linux worker tests offline in the project's Colima VM on Mac.
set -euo pipefail
cd "$(dirname "$0")/../.."
. tools/env.sh
mkdir -p .work
config=$(mktemp -d .work/runner-docker.XXXXXXXX)
trap 'rm -rf "$config"' EXIT
unset DOCKER_CONTEXT
export DOCKER_HOST="unix://$HOME/.colima/cauldron/docker.sock" DOCKER_CONFIG="$PWD/$config"
COPYFILE_DISABLE=1 tar --no-xattrs -cf - tools/limit.ts tools/runner |
  docker run -i --pull=never --rm --init --name "cauldron-guard-$$" --network none \
    --cpus=1 --memory=384m --pids-limit=96 --read-only --tmpfs /tmp:rw,exec,size=48m \
    "$CAULDRON_MIRROR/library/node:24" timeout 90 sh -ec '
      export NODE_COMPILE_CACHE=/tmp/compiled
      cd /tmp
      tar -xf -
      uname -sm
      node -v
      python3 -B tools/runner/test_guard.py'
