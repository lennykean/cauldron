# For all scripts here: starts the server in the background, and waits until it answers.
start() {
  gosu mysql mariadbd --datadir=/data --skip-networking=0 "$@" >>/tmp/log 2>&1 &
  server=$!
  until mariadb-admin ping >/dev/null 2>&1; do
    kill -0 $server 2>/dev/null || { cat /tmp/log; exit 1; }
    sleep 0.05
  done
}

stop() {
  mariadb-admin shutdown
  wait $server
  echo "server ended with $?"
}
