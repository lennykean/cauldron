#!/bin/sh
# Stands in for a program that can complete its arguments, in the way that Docker's does.
if [ "$1" != __completeNoDesc ]; then
	echo "$0: $*"
	exit
fi
shift
# What it was asked for, for the test.
printf '<%s>' "$@" >> /tmp/asked
echo " $COLOR" >> /tmp/asked
[ $# = 1 ] && what=command || what=$1
[ $# = 1 ] || while [ $# -gt 1 ]; do shift; done
case $what:$1 in
	command:*) printf 'ps\nrun\nrename\nrestart\n:4\n' ;;
	ps:--format=*) printf 'json\ntable\n:4\n' ;;
	ps:--f*) printf -- '--filter\n:4\n' ;;
	ps:*) printf -- '--all\n--filter\n:4\n' ;;
	run:*) printf 'alpine\nalpine:3.25\nbusybox\n:6\n' ;;
	order:*) printf 'zebra\nant\n:36\n' ;;
	compose:*) printf 'yml\nyaml\n:8\n' ;;
	folder:*) printf ':16\n' ;;
	files:*) printf ':0\n' ;;
	error:*) printf 'nothing\n:1\n' ;;
	odd:*) printf 'this is no answer\n' ;;
	slow:*) sleep 60 ;;
	half:*) printf 'one\ntwo\n'; sleep 60 ;;
	words:*) printf 'a b\n$x\n:4\n' ;;
	*) printf ':4\n' ;;
esac
