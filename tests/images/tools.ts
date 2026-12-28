import { commands, sh } from '../src/commands.ts';

export default [
  commands('tools', {
    versions: 'bash --version | head -n 1; curl --version | head -n 1; jq --version; lua5.4 -v; openssl version; sqlite3 --version; tmux -V; vim --version | head -n 1; ssh -V 2>&1',
    jq: {
      run: sh`jq -c '.people | map(select(.age > 26)) | {names: map(.name), total: (map(.age) | add), first: .[0]}'; echo '[3,1,2]' | jq -r 'sort | @csv, (map(. * 2) | join("-"))'; echo '{' | jq .; echo $?`,
      input: '{"people": [{"name": "Ann", "age": 30}, {"name": "Bob", "age": 25}, {"name": "Cy", "age": 41.5}]}',
    },
    sqlite: sh`
      printf 'CREATE TABLE t (n INT, name TEXT);\nINSERT INTO t VALUES (1, "a"), (2, "b");\n.mode box\nSELECT *, n * 1.5 AS more FROM t;\n.schema\n' | sqlite3 test.db
      sqlite3 -csv test.db 'SELECT count(*), max(name) FROM t'; sqlite3 test.db .dump; sqlite3 test.db 'SELEC'; echo $?
    `,
    lua: sh`lua5.4 -e 'local t = {} for i = 1, 5 do t[#t + 1] = i ^ 2 end print(table.concat(t, " "), ("x"):rep(3), #"äö", 7 // 2, 1 << 40, os.getenv("HOME")) print(pcall(error, "caught")) for word in ("a b c"):gmatch("%a") do io.write(word, ";") end print()'`,
    openssl: sh`
      cd /tmp; openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -out key.pem 2>/dev/null; openssl req -x509 -key key.pem -subj /CN=test -days 1 -out cert.pem
      openssl x509 -in cert.pem -noout -subject -issuer; echo text | openssl dgst -sha256; echo secret | openssl enc -aes-256-cbc -pbkdf2 -pass pass:x | openssl enc -d -aes-256-cbc -pbkdf2 -pass pass:x
      echo text >file; openssl dgst -sha256 -sign key.pem -out signature file; openssl pkey -in key.pem -pubout -out public.pem; openssl dgst -sha256 -verify public.pem -signature signature file; openssl rand -hex 8 | wc -c
    `,
    'curl-tls': sh`
      cd /tmp; openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -subj /CN=localhost -addext subjectAltName=DNS:localhost -keyout key.pem -out cert.pem 2>/dev/null
      mkdir www; echo 'over TLS' >www/page; cd www; openssl s_server -accept 127.0.0.1:4433 -cert ../cert.pem -key ../key.pem -WWW -quiet & until curl -s --cacert /tmp/cert.pem https://localhost:4433/page; do sleep 0.05; done
      curl -s https://localhost:4433/page; echo $?; curl -s --cacert /tmp/cert.pem -o /dev/null -w '%{http_code} %{ssl_verify_result} %{scheme}\n' https://localhost:4433/page; kill $!
    `,
    compression: sh`
      cd /tmp; seq 1 50000 >data; for tool in xz zstd 'zstd -T2 -19' 'xz -T2'; do $tool -c data | \${tool%% *} -dc | cmp - data && echo same; done 2>&1; zip -q all.zip data && unzip -p all.zip data | md5sum
    `,
    rsync: sh`
      cd /tmp; mkdir -p from/a; seq 1 1000 >from/a/numbers; ln -s a from/link; rsync -a --itemize-changes from/ to/; echo more >>from/a/numbers; rsync -a --itemize-changes from/ to/; rm from/link; rsync -a --delete --itemize-changes from/ to/; diff -r from to && echo same
    `,
    ssh: sh`
      ssh-keygen -A >/dev/null; mkdir -p -m 700 ~/.ssh; ssh-keygen -q -t ed25519 -N '' -f ~/.ssh/id_ed25519; cp ~/.ssh/id_ed25519.pub ~/.ssh/authorized_keys; sed -i 's/^root:[^:]*:/root:*:/' /etc/shadow
      /usr/sbin/sshd -p 2222; alias ssh="ssh -p 2222 -o StrictHostKeyChecking=no -o LogLevel=ERROR"; until ssh localhost true 2>/dev/null; do sleep 0.1; done
      ssh localhost 'echo from the other side; id -un; exit 3'; echo $?; echo piped | ssh localhost cat; ssh -tt localhost tty </dev/null | grep -c /dev/pts
      scp -q -P 2222 -o StrictHostKeyChecking=no -o LogLevel=ERROR /etc/passwd localhost:/tmp/copy; cmp /etc/passwd /tmp/copy && echo copied
    `,
    vim: { run: sh`cd /tmp; printf 'old one\nb\nc\n# comment\nold two\n' >text; vim -es -u NONE text <vim.txt; echo $?; cat result`, files: ['vim.txt'] },
    'vim-terminal': {
      run: ['vim', '-u', 'NONE', '-N', '/tmp/new.txt'],
      env: ['TERM=xterm'],
      typing: [{ after: '[New]', type: 'ihello vim\x1b' }, { after: 'hello vim', type: ':wq\r' }],
    },
    less: { run: 'seq 1 100 >/tmp/numbers; less /tmp/numbers', env: ['TERM=xterm'], typing: [{ after: '/tmp/numbers', type: ' ' }, { after: '46', type: 'G' }, { after: '(END)', type: 'q' }] },
    tmux: sh`
      export TERM=xterm; tmux new-session -d -s work -x 80 -y 24 'PS1="$ " sh'; tmux send-keys -t work 'echo in tmux $((6 * 7))' Enter
      until tmux capture-pane -p -t work | grep -q '^in tmux 42'; do sleep 0.05; done; tmux split-window -t work 'sleep 100'; tmux list-panes -t work -F '#{pane_index} #{pane_width}x#{pane_height} #{pane_current_command}'
      tmux capture-pane -p -t work.0 | head -n 2; tmux list-sessions -F '#{session_name} #{session_windows}'; tmux kill-server; tmux list-sessions; echo $?
    `,
    htop: { run: ['htop', '--version'] },
    procps: sh`
      sleep 100 & sleep 101 & until [ "$(pgrep -c sleep)" = 2 ]; do sleep 0.01; done; ps -eo user,stat,args --sort=args | grep '[s]leep 10'; pgrep -f 'sleep 101' | wc -l; pkill -f 'sleep 100'; wait %1; echo $?
      kill %2; free -b | awk '/Mem/ { print ($2 == $3 + $4 + $6 || $2 > $3) ? "sane" : $0 }'; top -b -n 1 | grep -c COMMAND; pidof sh | wc -w | grep -c .; uptime | grep -c load
    `,
    'util-linux': sh`script -qec 'stty size; tty | cut -c 1-9' /dev/null; flock /tmp/lock echo locked; flock -n /tmp/lock true; echo $?; hexdump -C -n 16 /etc/passwd; column -t -s: /etc/group | head -n 2; getopt -o ab: -l long: -- -a -b x --long y rest`,
  }, { shell: 'bash' }),
];
