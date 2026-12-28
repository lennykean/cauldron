# Processes that bash controls: substitution, coprocesses and jobs.
diff <(seq 1 5) <(seq 1 6)
seq 1 3 | tee >(tr 1-3 a-c >/tmp/letters) >/dev/null
until [ -s /tmp/letters ]; do sleep 0.01; done
cat /tmp/letters

coproc upper { while read -r line; do echo "${line^^}"; done; }
echo "through a coprocess" >&"${upper[1]}"
read -r answer <&"${upper[0]}"
echo "$answer"
exec {upper[1]}>&-
wait "$upper_PID"
echo $?

read -r -t 0.1 nothing < <(sleep 100)
echo $?
read -r -n 3 some <<<abcdef
echo "$some"

for i in 3 1 2; do (exit "$i") & pids+=($!); done
for pid in "${pids[@]}"; do wait "$pid"; echo $?; done
(sleep 0.3; exit 1) &
(exit 5) &
wait -n
echo $?
wait

set -m
sleep 100 &
jobs
kill %1
wait %1
echo $?
sleep 100 &
kill -STOP %1
until [[ $(jobs) == *Stopped* ]]; do sleep 0.01; done
jobs | sed 's/^\[\(.\)\].* \(Stopped\).* \(sleep.*\)/\1 \2 \3/'
kill -KILL %1
wait 2>/dev/null
trap 'echo USR1' USR1
kill -USR1 $$
(kill -USR1 $$)
timeout 0.1 sleep 100
echo $?
