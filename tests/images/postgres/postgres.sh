# For all scripts here: starts the server in the background, and waits until it answers.
start() {
  gosu postgres postgres "$@" >>/tmp/log 2>&1 &
  server=$!
  wait_for_server
}

wait_for_server() {
  until pg_isready -q -h 127.0.0.1; do
    kill -0 $server 2>/dev/null || { cat /tmp/log; exit 1; }
    sleep 0.05
  done
}

# SIGINT means: end all connections and stop.
stop() {
  kill -INT $server
  wait $server
  echo "server ended with $?"
}

sql() {
  psql -X -q -U postgres -h 127.0.0.1 "$@"
}

# until_says TEXT QUERY
until_says() {
  until [ "$(sql -At -c "$2")" = "$1" ]; do sleep 0.02; done
}
