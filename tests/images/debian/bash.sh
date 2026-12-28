# What bash can do on its own, without other programs.
fruits=(apple banana cherry)
fruits+=(date)
echo "${#fruits[@]} ${fruits[-1]} ${fruits[@]:1:2} ${fruits[*]/an/AN}"
declare -A ages=([ann]=30 [bob]=25)
ages[cy]=41
for name in $(printf '%s\n' "${!ages[@]}" | sort); do echo "$name=${ages[$name]}"; done
unset 'fruits[1]'
echo "${!fruits[@]}"

text="Hello World"
echo "${text^^} ${text,,} ${text:6} ${text/World/there} ${text//o/0} ${#text} ${text%% *}"
[[ $text =~ ^([A-Z][a-z]+)\ (.*)$ ]] && echo "${BASH_REMATCH[1]}-${BASH_REMATCH[2]}"
[[ $text == H*d && ! -e /nosuchfile ]] && echo match
echo {a..e} {1..10..3} {x,y}{1,2}
echo $((16#ff)) $((2 ** 40)) $((7 / 2)) $((RANDOM >= 0)) $((1 ? 5 : 6))
for ((i = 0; i < 3; i++)); do printf '%s,' "$i"; done
echo
printf -v padded '%05.1f|%-5s|%q' 3.14159 ab "it's"
echo "$padded"
printf '%(%F %T)T\n' 0

mapfile -t lines < <(printf 'one\ntwo\nthree\n')
echo "${#lines[@]} ${lines[1]}"
IFS=: read -r first second rest <<<"a:b:c:d"
echo "$first $second $rest"
case $first in [a-c]*) echo letter ;; *) echo other ;; esac

swap() {
  local -n one=$1 two=$2
  local kept=$one
  one=$two two=$kept
}
x=1 y=2
swap x y
echo "$x $y"

false | true | (exit 3)
echo "${PIPESTATUS[@]}"
set -o pipefail
(exit 4) | cat
echo $?
trap 'echo "error on line $LINENO"' ERR
false
trap - ERR
(trap 'echo leaving' EXIT; echo inside)
echo "$BASH_VERSINFO $SHLVL $((SECONDS < 100)) $((EPOCHSECONDS > 1700000000))"
exec {number}>/tmp/numbered
echo through >&$number
exec {number}>&-
cat /tmp/numbered
shopt -s nullglob extglob
echo /etc/@(passwd|group) /nosuch*
