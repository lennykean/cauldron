# Starts the application like the image does, and uses it like a few people at the same time.
cd /app
puma --bind tcp://127.0.0.1:9292 --threads 4 --silent & server=$!
at=http://127.0.0.1:9292
until curl -s -o /dev/null $at/; do sleep 0.05; done
curl -s -d text=hello $at/notes
curl -s -c /tmp/jar -d name=Ann $at/login
curl -s -b /tmp/jar -H 'Content-Type: application/json' -d '{"text": "a <b>bold</b> start äöü"}' $at/notes
# `sort` waits for all of them.
for i in $(seq 10 21); do curl -s -b /tmp/jar -d "text=note $i" $at/notes & done | sort | uniq -c | tr -s ' '
curl -s $at/notes
curl -s -b /tmp/jar $at/
seq 100000 >/tmp/numbers.txt; curl -s -F file=@/tmp/numbers.txt $at/upload; sha1sum </tmp/numbers.txt | cut -c1-40
curl -sN $at/countdown
curl -s -o /dev/null -w '%{http_code} %{content_type}\n' $at/nothing
kill $server; wait $server; echo "the server: $?"
