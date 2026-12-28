# Commits again and again, and says when git has confirmed something.
#   commits.sh NUMBER       begins with this number, until somebody ends it
cd /work || exit 1
number=$1
git config --global user.name Ada
git config --global user.email ada@example.com
git config --global --add safe.directory /work
[ -d .git ] || git init -q -b main . || exit 1

change() {
  number=$((number + 1))
  echo "$number" > "file $((number % 17))"
  echo "line $number" >> log
}

commit() {
  git add -A && git commit -q -m "number $number" && echo "committed $number $(git rev-parse HEAD)"
}

while :; do
  change; commit || exit 1
  change; commit || exit 1
  # Work on a branch, which then moves to the newest commit of the main one.
  git checkout -q -b "topic-$number" HEAD~1 || exit 1
  number=$((number + 1))
  echo "$number" > "topic $((number % 5))"
  commit || exit 1
  git rebase -q main || exit 1
  git checkout -q main && git merge -q --ff-only "topic-$((number - 1))" && echo "committed $number $(git rev-parse HEAD)" || exit 1
  git branch -q -D "topic-$((number - 1))"
  [ $((number % 30)) -ge 3 ] || git gc -q || exit 1
done
