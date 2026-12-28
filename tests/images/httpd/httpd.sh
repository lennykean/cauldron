# For all scripts here: starts Apache in the background, and waits until it answers.
start() {
  # Without a name, it would look for that of the container in the DNS, for seconds.
  httpd-foreground -c 'ServerName localhost' "$@" >>/tmp/log 2>&1 &
  server=$!
  until wget -q -O /dev/null http://127.0.0.1/ 2>/dev/null; do
    kill -0 $server 2>/dev/null || { cat /tmp/log; exit 1; }
    sleep 0.05
  done
}

# The image's stop signal: ends the connections first.
stop() {
  kill -WINCH $server
  wait $server
  echo "httpd ended with $?"
}
