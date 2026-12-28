# For all scripts here: starts the server in the background, and waits until it answers.
start() {
  caddy run "$@" >>/tmp/log 2>&1 &
  server=$!
  until wget -q -O /dev/null http://127.0.0.1/ 2>/dev/null; do
    kill -0 $server 2>/dev/null || { cat /tmp/log; exit 1; }
    sleep 0.05
  done
}

stop() {
  kill $server
  wait $server
  echo "caddy ended with $?"
}
