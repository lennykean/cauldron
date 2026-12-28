# Source this for "archive".

# Prints the path of a source archive. Downloads it if necessary, and checks its digest.
# archive URL SHA256
archive() {
  path=$CAULDRON_MAIN/.cache/downloads/${1##*/}
  if [ ! -f "$path" ]; then
    mkdir -p "$(dirname "$path")"
    curl -fsSL -o "$path.$$" "$1"
    mv "$path.$$" "$path"
  fi
  echo "$2  $path" | shasum -a 256 --check --status || { echo "$path has the wrong digest" >&2; return 1; }
  echo "$path"
}
