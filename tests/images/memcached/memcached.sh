# For all scripts here: starts the server in the background, and waits until it answers.
start() {
  memcached "$@" >>/tmp/log 2>&1 &
  server=$!
  until nc 127.0.0.1 11211 </dev/null 2>/dev/null; do
    kill -0 $server 2>/dev/null || { cat /tmp/log; exit 1; }
    sleep 0.02
  done
}

# Sends commands in the text protocol. After `quit`, the server ends the connection.
ask() {
  printf "$1quit\r\n" | nc 127.0.0.1 11211
}

stop() {
  kill -INT $server
  wait $server
  echo "server ended with $?"
}
