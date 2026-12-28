import { commands } from '../src/commands.ts';

/** Goroutine numbers, addresses and lines of the standard library. */
const trace: [RegExp, string][] = [[/0x[0-9a-f]+/g, '0xN'], [/goroutine \d+/g, 'goroutine N'], [/\+0xN/g, '']];

export default [
  // Programs in Go are in most images of the cloud, so these matter more than the compiler.
  commands('go-scratch', {
    entrypoint: { run: ['a', 'b c'], entrypoint: true },
    hello: ['/hello'],
    panics: { run: ['/panics'], replace: trace },
    web: ['/web'],
  }),
  commands('go-programs', {
    hello: ['hello', 'argument'],
    files: ['files'],
    goroutines: ['goroutines'],
    'one-thread': { run: ['goroutines'], env: ['GOMAXPROCS=1'] },
    panics: { run: ['panics'], replace: trace },
    processes: ['processes'],
    web: ['web'],
    start: { benchmark: 'Starts a Go program 50 times', run: 'i=0; while [ $i -lt 50 ]; do hello >/dev/null; i=$((i + 1)); done' },
    trees: { benchmark: 'Binary trees: the garbage collector', run: 'trees' },
    compute: { benchmark: 'Tight loops, a matrix and SHA-256', run: 'compute' },
  }),
  commands('golang', {
    version: ['go', 'version'],
    env: 'go env GOOS GOARCH GOROOT GOPATH CGO_ENABLED GOPROXY',
    fmt: 'printf "package main\\nfunc main(){println( 1+1 )}\\n" >/tmp/x.go; gofmt -d /tmp/x.go | tail -n +4; go doc strings.ToUpper',
    // The whole runtime gets compiled for this.
    'build-cold': { run: 'printf "package main\\nfunc main() { println(6 * 7) }\\n" >/tmp/x.go; cd /tmp; go build -p 2 x.go; ./x', limit: 900 },
  }),
  commands('golang-warm', {
    build: 'go build hello.go; ./hello; ls hello*',
    run: 'go run goroutines.go',
    'build-static': 'CGO_ENABLED=0 GOARCH=amd64 go build -o web web.go; head -c 20 web | od -A n -t x1',
    vet: 'cd adder; go vet ./...; echo $?',
    test: { run: 'cd adder; go test -v ./...; echo $?', replace: [[/\([\d.]+s\)/g, '(Ns)'], [/\t[\d.]+s$/gm, '\tNs']] },
    'compile-error': 'cd /tmp; printf "package main\\nfunc main() { x := 1 }\\n" >x.go; go build x.go; echo $?',
    'build-time': { benchmark: 'Compiles and links a small program', run: 'echo "// changed" >>hello.go; go build hello.go; ./hello' },
  }, { files: ['adder'] }),
];
