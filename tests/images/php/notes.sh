# Uses notes.php like a few people at the same time.
PHP_CLI_SERVER_WORKERS=4 php -S 127.0.0.1:8080 notes.php 2>/dev/null & server=$!
at=http://127.0.0.1:8080
until curl -s -o /dev/null $at/; do sleep 0.05; done
curl -s -d name=Ann -d password=secret $at/register
curl -s -d name=Ann -d password=other $at/register
curl -s -d name=Ann -d password=wrong $at/login
curl -s -d text=hello $at/notes
curl -s -c jar -d name=Ann -d password=secret $at/login
curl -s -b jar -H 'Content-Type: application/json' -d '{"text": "a <b>bold</b> start äöü"}' $at/notes
# `sort` waits for all of them.
for i in $(seq 10 21); do curl -s -b jar -d "text=note $i" $at/notes & done | sort | uniq -c | tr -s ' '
curl -s $at/notes
curl -s --compressed -b jar $at/
seq 100000 >numbers.txt; curl -s -F file=@numbers.txt $at/upload; sha1sum <numbers.txt | cut -c1-40
curl -s -o /dev/null -w '%{http_code} %{content_type}\n' $at/nothing
kill $server; wait $server; echo "the server: $?"
