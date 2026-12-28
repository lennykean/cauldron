#!/bin/sh
# Makes the image for the story `agent`, and a registry in the project's VM that has it.
#   tests/story/agent/registry.sh PATH_OF_CLAUDE [IMAGE]
#
# It says how to start the story with it, and how to end the registry. What belongs to an image has its hash in
# the name, because the server of the tests keeps images by name for everybody who tests on this PC.
#
# PATH_OF_CLAUDE is the program from the npm package for linux-arm64, and IMAGE is node:24-slim. For the build
# with musl, take the program from linux-arm64-musl and the image node:24-alpine.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
. "$here/../../../tools/env.sh"
base=${2:-node:24-slim}
image=$( (echo "$base"; cat "$1" "$here/Dockerfile" "$here/../../agents/model.ts") | shasum -a 256 | cut -c 1-12)
name=cauldron-story-agent-$image
context=$CAULDRON_MAIN/.cache/story-agent/$image
mkdir -p "$context"
cp "$1" "$context/claude"
cp "$here/../../agents/model.ts" "$here/Dockerfile" "$context/"
chmod 755 "$context/claude"
# As npm has it, for the story in which the page downloads it.
tar -cf - -C "$(dirname "$(dirname "$1")")" package/claude package/package.json | gzip -1 > "$context/claude.tgz"
local_image=cauldron-story-agent:latest
printf "*\n!claude\n!model.ts\n" > "$context/.dockerignore"
built=$(docker build --quiet --build-arg BASE="$CAULDRON_MIRROR/library/$base" --tag "$local_image" "$context")
docker rm -fv "$name-registry" > /dev/null 2>&1 || true
docker run --detach --rm --name "$name-registry" --publish 127.0.0.1:0:5000 "$CAULDRON_MIRROR/library/registry:3" > /dev/null
address=127.0.0.1:$(docker port "$name-registry" 5000 | sed 's/.*://')
remote_image="$address/library/cauldron-agent:$image"
pushed=0
cleanup() {
  docker rmi "$remote_image" > /dev/null 2>&1 || true
  if [ "$pushed" != 1 ]; then
    docker rm -fv "$name-registry" > /dev/null 2>&1 || true
  fi
}
on_signal() {
  cleanup
  trap - EXIT
  exit 130
}
trap cleanup EXIT
trap on_signal INT TERM
docker tag "$built" "$remote_image"
docker push --quiet "$remote_image"
docker rmi "$remote_image" > /dev/null
pushed=1
echo "CAULDRON_MIRROR=$address STORY_AGENT=$image node tests/story/run.ts agent"
echo "docker rm -fv $name-registry"
