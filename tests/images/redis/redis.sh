# For all scripts here: starts servers in the background, and waits until they answer.
start() {
  redis-server --save '' "$@" >>log 2>&1 &
  server=$!
  until redis-cli ping >/dev/null 2>&1; do
    kill -0 $server 2>/dev/null || { cat log; exit 1; }
    sleep 0.02
  done
}

stop() {
  redis-cli shutdown nosave
  wait $server
  echo "server ended with $?"
}

# until_says TEXT COMMAND...
until_says() {
  text=$1
  shift
  until "$@" 2>/dev/null | grep -q "$text"; do sleep 0.02; done
}
