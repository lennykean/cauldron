# Every session begins with this. "r" shows a command, runs it, and shows its exit code
# if that is not 0. "tick" moves the clock of commits by a minute.
r() {
  echo "\$ $*"
  "$@"
  code=$?
  [ "$code" = 0 ] || echo "=> $code"
}
time=1112911993
tick() {
  time=$((time + 60))
  export GIT_COMMITTER_DATE="$time -0700" GIT_AUTHOR_DATE="$time -0700"
}
# commit MESSAGE FILE...: changes files and commits them
commit() {
  message=$1
  shift
  for file; do
    mkdir -p "$(dirname "$file")"
    echo "$message" >> "$file"
    git add "$file"
  done
  tick
  git commit -qm "$message"
}
git config --global init.defaultBranch main
git config --global advice.detachedHead false
# With threads, the contents of packs depend on their number.
git config --global pack.threads 1
