# For all scripts here: starts nginx in the background, and waits until it answers.
start() {
  nginx -g 'daemon off;' "$@" >>/tmp/nginx.log 2>&1 &
  server=$!
  until curl -s -o /dev/null http://127.0.0.1/; do
    kill -0 $server 2>/dev/null || { cat /tmp/nginx.log; exit 1; }
    sleep 0.02
  done
}

stop() {
  nginx -s quit 2>/dev/null
  wait $server
  echo "nginx ended with $?"
}

# configure TEXT: what the server on port 80 does, in place of the image's configuration.
configure() {
  echo "$1" >/etc/nginx/conf.d/default.conf
}

# The answers contain the time.
get() {
  curl -s "$@" | sed 's/^Date: .*/Date: now/'
}
