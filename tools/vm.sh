#!/bin/sh
# Creates the virtual machine with the project's own Docker on a Mac, or adds what is
# missing in it. Running it again changes nothing. It needs Colima and the docker
# command, and leaves all other Docker contexts alone. To remove everything:
#   colima delete cauldron
set -eu
cd "$(dirname "$0")"
. ./env.sh

if ! colima status cauldron >/dev/null 2>&1; then
  colima start cauldron --cpu 8 --memory 10 --disk 60 --vm-type vz --mount-type virtiofs --activate=false
fi

# A mirror of Docker Hub, which limits downloads.
if ! docker inspect cauldron-mirror >/dev/null 2>&1; then
  docker run -d --name cauldron-mirror --restart unless-stopped -p "$CAULDRON_MIRROR:5000" \
    -e REGISTRY_PROXY_REMOTEURL=https://registry-1.docker.io registry:3
fi

in_vm() { colima ssh --profile cauldron -- sudo sh -euc "$1"; }

# Docker's proxy for the mirror holds so many pipes that root reaches its limit. New ones
# then have 8 KB instead of 64 KB, and tests of pipes give wrong results.
in_vm '
  setting=/etc/sysctl.d/90-cauldron.conf
  if [ ! -e $setting ]; then
    echo "fs.pipe-user-pages-soft = 0" > $setting
    sysctl -q -p $setting
  fi'

# amd64 programs run in QEMU. Colima brings version 7.0, which does not know many of
# Linux's calls, so a current one from Debian is registered as well. Linux uses the one
# that was registered last. It is no real CPU, and it answers some calls itself.
if ! in_vm 'test -e /usr/local/bin/qemu-x86_64-10'; then
  docker run --rm -v /usr/local/bin:/vm "$CAULDRON_MIRROR/library/debian:trixie-slim" sh -euc '
    apt-get -qq update
    apt-get -qq install -y --no-install-recommends qemu-user >/dev/null
    cp "$(readlink -f /usr/bin/qemu-x86_64)" /vm/qemu-x86_64-10'
fi
in_vm '
  setting=/etc/binfmt.d/zz-qemu10-x86_64.conf
  magic="\\x7f\\x45\\x4c\\x46\\x02\\x01\\x01\\x00\\x00\\x00\\x00\\x00\\x00\\x00\\x00\\x00\\x02\\x00\\x3e\\x00"
  mask="\\xff\\xff\\xff\\xff\\xff\\xfe\\xfe\\x00\\xff\\xff\\xff\\xff\\xff\\xff\\xff\\xff\\xfe\\xff\\xff\\xff"
  if [ ! -e $setting ]; then
    printf "%s\n" ":qemu10-x86_64:M::$magic:$mask:/usr/local/bin/qemu-x86_64-10:POCF" > $setting
  fi
  if [ ! -e /proc/sys/fs/binfmt_misc/qemu10-x86_64 ]; then
    cat $setting > /proc/sys/fs/binfmt_misc/register
  fi'

echo "Docker runs in the context $DOCKER_CONTEXT."
