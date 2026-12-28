#!/usr/bin/env bash
set -euo pipefail

# Mounts files of ours, and runs the test programs on them.
#   run.sh volume|worker
#   run.sh container IMAGE    the files that the container needs are in /image
MODE="$1"
MOUNT="/tmp/mnt"
STORE="/tmp/store"
mkdir -p "$MOUNT" "$STORE"

cargo build --quiet --release --package wci-fuse --manifest-path /work/Cargo.toml --target-dir /target -j3

EXTRA=()
if [ "$MODE" = "container" ]; then
  cp /image/* "$STORE/"
  EXTRA=(--image "$2")
elif [ "$MODE" = "worker" ]; then
  EXTRA=(--worker)
fi

/target/release/wci-fuse "$STORE" "$MOUNT" "${EXTRA[@]}" &
FUSE_PID=$!

for _ in $(seq 1 100); do
  if mountpoint -q "$MOUNT"; then
    break
  fi
  if ! kill -0 "$FUSE_PID" 2>/dev/null; then
    echo "wci-fuse exited before mounting" >&2
    wait "$FUSE_PID"
    exit 1
  fi
  sleep 0.05
done

if ! mountpoint -q "$MOUNT"; then
  echo "FUSE mount timed out" >&2
  kill "$FUSE_PID" 2>/dev/null || true
  exit 1
fi

TEST_DIR="$MOUNT"
if [ "$MODE" = "container" ]; then
  # Verify image files are visible and writable-layer operations work on top of them
  test -f "$MOUNT/etc/alpine-release"
  ORIG_SIZE=$(stat -c %s "$MOUNT/etc/passwd")
  # Metadata-only change on an image file
  chmod 0640 "$MOUNT/etc/passwd"
  test "$(stat -c %a "$MOUNT/etc/passwd")" = "640"
  test "$(stat -c %s "$MOUNT/etc/passwd")" = "$ORIG_SIZE"
  # Hard link, rename, and delete image files
  ln "$MOUNT/etc/alpine-release" "$MOUNT/etc/alpine-release.link"
  mv "$MOUNT/etc/alpine-release.link" "$MOUNT/etc/alpine-release.moved"
  rm "$MOUNT/etc/alpine-release"
  test ! -e "$MOUNT/etc/alpine-release"
  test -f "$MOUNT/etc/alpine-release.moved"
  # Copy-on-write on an image file
  echo "# appended" >> "$MOUNT/etc/hosts"
  grep -q "# appended" "$MOUNT/etc/hosts"
  mkdir -p "$MOUNT/pjdtest"
  TEST_DIR="$MOUNT/pjdtest"
fi

echo "=== Running pjdfstest ($MODE) ==="
set +e
(cd "$TEST_DIR" && prove -j 4 -r /pjdfstest/tests)
PJD_STATUS=$?
set -e

if [ "$MODE" = "volume" ] || [ "$MODE" = "worker" ]; then
  echo "=== Running fsx ($MODE) ==="
  fsx -N 20000 "$TEST_DIR/fsx-file"
  rm -f "$TEST_DIR/fsx-file"
fi

fusermount3 -u "$MOUNT"
wait "$FUSE_PID"
FUSE_STATUS=$?
echo "=== Finished ($MODE): pjdfstest=$PJD_STATUS wci-fuse=$FUSE_STATUS ==="
exit $((PJD_STATUS || FUSE_STATUS))
