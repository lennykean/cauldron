#!/bin/sh
# The linker for the emulator. It does what rustc asks for, and also links the same code for the other
# places where the emulator can be: only the addresses are different there. cpu/build.mjs names them
# with --place=ADDRESS,MEMORY,FILE, with the size of a process's memory at the beginning.
places=
for argument do
  shift
  case $argument in
    --place=*) places="$places ${argument#--place=}" ;;
    *) set -- "$@" "$argument" ;;
  esac
done
linker=$(dirname "$(command -v wasm-ld)")/../rust-lld
for place in $places; do
  file=${place##*,}
  numbers=${place%,*}
  "$linker" "$@" --global-base="${numbers%,*}" --initial-memory="${numbers#*,}" -o "$file" || exit
done
exec "$linker" "$@"
