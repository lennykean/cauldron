#!/bin/sh
# Records builds of BuildKit, for the tests of src/build: what it tells about each of them, and how
# Docker's client prints that as text and on a terminal. It needs an engine that nobody else uses, a
# registry with the images as Docker Hub, and the plugin buildx:
#
#   DOCKER_HOST=tcp://127.0.0.1:2375 tests/build/record.sh
set -eu
here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
trap 'rm -r "$work"' EXIT
mkdir "$work/context"
echo content > "$work/context/a.txt"

# record NAME FLAG... < DOCKERFILE
record() {
  name=$1; shift
  docker build --metadata-file "$work/result.json" -t "recorded:$name" -f - "$@" "$work/context" > /dev/null 2>&1 || true
  # The newest one, also if it has failed.
  id=$(docker buildx history ls --format '{{.Ref}}' --no-trunc | head -n 1 | sed 's|.*/||')
  docker buildx history logs --progress=rawjson "$id" 2> "$here/$name.jsonl"
  docker buildx history logs --progress=plain "$id" 2> "$here/$name.txt"
  # `script` is a terminal with 80 columns. Only the last picture counts, without its colours.
  script -q "$work/screen" docker buildx history logs --progress=tty "$id" > /dev/null
  perl -0777 -pe 's/.*\e\[\?25l//s; s/\e\[[0-9;?]*[A-Za-z]//g; s/\r//g; s/ +$//gm' "$work/screen" > "$here/$name.screen"
}

cat > "$work/Dockerfile" <<'END'
FROM alpine AS first
WORKDIR /app
COPY . .
RUN echo one; printf 'two\n\033[32mthree\033[0m\nno end'
FROM alpine
COPY --from=first /app /app
RUN sleep 1.2; echo done
END
record simple --no-cache < "$work/Dockerfile"
record cached < "$work/Dockerfile"
record failed --no-cache <<'END'
FROM alpine AS slow
RUN sleep 20
FROM alpine AS broken
RUN for i in $(seq 12); do echo line $i; done; sleep 1; echo problem >&2; exit 17
FROM alpine
COPY --from=slow /etc/issue /
COPY --from=broken /etc/issue /
END
record layers --no-cache <<'END'
FROM python:3-alpine
RUN python --version
END
