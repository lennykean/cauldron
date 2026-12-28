# A child of fork starts in a worker where another program ran before, whose translated code
# is at the same addresses. If any of it is still in place, the child runs the wrong code.
export LC_ALL=C
cd /tmp
seq 1 20000 >n

others() {
  sort -rn n | md5sum
  sed 's/1/2/g' n | grep -c 2
  awk '{ x += $1 * 2; y[$1 % 10]++ } END { print x }' n
  tr 1 2 <n | cut -c1-3 | uniq -c | md5sum
  perl -e '$s{$_ % 100} += $_ for 1..60000; print $s{7}, "\n"; print +(sort { $a <=> $b } map { $_ * 7 % 1000 } 1..5000)[4], "\n"'
}

child() {
  local sum=0 i text
  for ((i = 0; i < 3000; i++)); do
    sum=$((sum + i)) text=${text}a text=${text#a}
  done
  echo "$sum$text"
}

for round in 1 2; do
  for i in 1 2 3 4; do others & done
  wait
  for i in {1..16}; do child & done
  wait
done | sort | uniq -c
