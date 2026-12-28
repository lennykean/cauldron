# The server, and `ask` for questions to it.
start() {
  mongod --dbpath /data/db --bind_ip 127.0.0.1 >/tmp/log 2>&1 & server=$!
  until ask 1 >/dev/null 2>&1; do sleep 0.2; kill -0 $server || exit; done
}
ask() { mongosh --quiet --norc shop --eval "$1"; }
stop() { kill $server; wait $server; echo "the end: $?"; }
