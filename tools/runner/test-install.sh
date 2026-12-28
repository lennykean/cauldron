#!/bin/bash
# Stand-ins for the two downloads. The actual installer runs only on the runner.
set -euo pipefail
cd "$(dirname "$0")/../.."
home=$(mktemp -d "${TMPDIR:-/tmp}/runner-home.XXXXXXXX")
trap 'rm -rf "$home"' EXIT
export LC_ALL=C HOME="$home" PATH="$home/bin:$PATH"
mkdir "$home/bin"
cat > "$home/bin/uname" <<'SCRIPT'
#!/bin/sh
echo "Linux x86_64"
SCRIPT
cat > "$home/bin/curl" <<'SCRIPT'
#!/bin/sh
echo "download" >> "$HOME/calls"
printf "incomplete" > "$TMPDIR/archive"
SCRIPT
chmod +x "$home/bin/"*
cache="$home/cauldron-runner/.cache"
if bash tools/runner/install.sh >"$home/log" 2>&1; then exit 1; fi
grep -q 'FAILED' "$home/log"
[ ! -e "$cache/node" ]
[ -z "$(find "$cache" -name 'install.*')" ]
echo "Rejected a corrupt archive and removed its temporary files"

# With all four tools already present it uses the repository's common setup.
mkdir -p "$cache/node/bin" "$cache/tools/wabt/bin" "$cache/cargo/bin"
cat > "$cache/node/bin/node" <<'SCRIPT'
#!/bin/sh
set -eu
[ "$CAULDRON_MAIN" = "$HOME/cauldron-runner" ]
case "$1" in
  -v) echo v25.8.1 ;;
  tools/setup.ts) test -f "$1" ;;
  tools/chrome.ts) test -f "$1" && echo "$HOME/bin/chrome" ;;
  *) exit 1 ;;
esac
SCRIPT
for program in "$cache/tools/wabt/bin/wasm-objdump" "$cache/tools/wabt/bin/wat2wasm"; do
  printf '#!/bin/sh\necho 1.0.42\n' > "$program"
  chmod +x "$program"
done
printf '#!/bin/sh\necho rustc 1.100.1\n' > "$cache/cargo/bin/rustc"
touch "$home/bin/chrome"
chmod +x "$cache/node/bin/node" "$cache/cargo/bin/rustc" "$home/bin/chrome"
bash tools/runner/install.sh
[ "$(cat "$home/calls")" = download ]
[ ! -e "$home/.profile" ]
[ ! -e "$home/.bashrc" ]
echo "Reused the tools without another download"
