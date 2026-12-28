// Starts `dlv dap` and does with it what an editor does, for ../../debuggers.ts.
//
// client launch-exec PROGRAM | launch-debug FOLDER | launch-test FOLDER | attach PID
package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"time"
)

type M = map[string]any

var (
	dlv    *exec.Cmd
	conn   net.Conn
	seq    int
	inbox  = make(chan M, 1000)
	kept   []M
	start  = time.Now()
	source = "/server/main.go"
)

func say(format string, args ...any) {
	fmt.Printf("%6d ms  %s\n", time.Since(start).Milliseconds(), fmt.Sprintf(format, args...))
}

func fail(format string, args ...any) { say("FAILED: "+format, args...); os.Exit(1) }

func read() {
	r := bufio.NewReader(conn)
	for {
		size := 0
		for {
			line, err := r.ReadString('\n')
			if err != nil {
				close(inbox)
				return
			}
			line = strings.TrimSpace(line)
			if line == "" {
				break
			}
			if v, ok := strings.CutPrefix(line, "Content-Length: "); ok {
				size, _ = strconv.Atoi(v)
			}
		}
		body := make([]byte, size)
		if _, err := io.ReadFull(r, body); err != nil {
			close(inbox)
			return
		}
		var m M
		json.Unmarshal(body, &m)
		inbox <- m
	}
}

func send(command string, args M) int {
	seq++
	body, _ := json.Marshal(M{"seq": seq, "type": "request", "command": command, "arguments": args})
	fmt.Fprintf(conn, "Content-Length: %d\r\n\r\n%s", len(body), body)
	return seq
}

func wait(what string, is func(M) bool) M {
	for i, m := range kept {
		if is(m) {
			kept = append(kept[:i:i], kept[i+1:]...)
			return m
		}
	}
	limit := time.After(400 * time.Second)
	for {
		select {
		case m, ok := <-inbox:
			if !ok {
				fail("connection closed, waiting for %s", what)
			}
			if m["event"] == "output" {
				fmt.Printf("           | %v\n", strings.TrimSpace(fmt.Sprint(m["body"].(M)["output"])))
				continue
			}
			if is(m) {
				return m
			}
			if m["success"] == false {
				fail("%v: %v %v", m["command"], m["message"], m["body"])
			}
			kept = append(kept, m)
		case <-limit:
			fail("no %s", what)
		}
	}
}

func reply(id int) M {
	m := wait("reply", func(m M) bool { return m["type"] == "response" && int(m["request_seq"].(float64)) == id })
	if m["success"] != true {
		fail("%v: %v %v", m["command"], m["message"], m["body"])
	}
	body, _ := m["body"].(M)
	return body
}

func call(command string, args M) M { return reply(send(command, args)) }

func event(name string) M {
	m := wait(name, func(m M) bool { return m["event"] == name })
	body, _ := m["body"].(M)
	return body
}

func list(m M, key string) []any { l, _ := m[key].([]any); return l }

func stopped() int {
	at := event("stopped")
	number, ok := at["threadId"].(float64)
	if !ok {
		say("stopped (%v), with no thread", at["reason"])
		return 0
	}
	id := int(number)
	frames := list(call("stackTrace", M{"threadId": id, "startFrame": 0, "levels": 20}), "stackFrames")
	top := frames[0].(M)
	say("stopped (%v) in %v, line %v, %d frames, goroutine %d", at["reason"], top["name"], top["line"], len(frames), id)
	return id
}

func locals(id int) {
	top := list(call("stackTrace", M{"threadId": id, "levels": 1}), "stackFrames")[0].(M)
	// The other variables have addresses in them.
	for _, s := range list(call("scopes", M{"frameId": top["id"]}), "scopes") {
		for _, v := range list(call("variables", M{"variablesReference": s.(M)["variablesReference"]}), "variables") {
			if v.(M)["name"] == "order" {
				say("  order = %v", v.(M)["value"])
			}
		}
	}
	got := call("evaluate", M{"expression": "len(order.Items)", "frameId": top["id"], "context": "watch"})
	say("  len(order.Items) = %v", got["result"])
}

// Passes on what somebody writes, but not lines with this text.
type without string

func (text without) Write(line []byte) (int, error) {
	if strings.Contains(string(line), string(text)) {
		return len(line), nil
	}
	return os.Stderr.Write(line)
}

func lineOf(text, path string) int {
	content, err := os.ReadFile(path)
	if err != nil {
		fail("%v", err)
	}
	for index, line := range strings.Split(string(content), "\n") {
		if strings.Contains(line, text) && strings.Contains(line, ":=") {
			return index + 1
		}
	}
	fail("no line with %s", text)
	return 0
}

func get(answers chan string) {
	for i := 0; i < 200; i++ {
		r, err := http.Get("http://127.0.0.1:8080/?item=lid")
		if err != nil {
			time.Sleep(20 * time.Millisecond)
			continue
		}
		b, _ := io.ReadAll(r.Body)
		r.Body.Close()
		answers <- strings.TrimSpace(string(b))
		return
	}
	answers <- "no answer"
}

func main() {
	mode, what := os.Args[1], os.Args[2]
	dlv = exec.Command("dlv", "dap", "--listen=127.0.0.1:0")
	out, _ := dlv.StdoutPipe()
	// Its language for scripts wants 4 GB of addresses, and says so if it has to do without. With us, it
	// always has to.
	dlv.Stderr = without("Starlark failed to allocate")
	if err := dlv.Start(); err != nil {
		fail("%v", err)
	}
	r := bufio.NewReader(out)
	line, _ := r.ReadString('\n')
	say("%s", strings.TrimSpace(line))
	go io.Copy(os.Stdout, r)
	address := strings.TrimSpace(line[strings.LastIndex(line, " ")+1:])
	var err error
	if conn, err = net.Dial("tcp", address); err != nil {
		fail("%v", err)
	}
	go read()
	call("initialize", M{"adapterID": "go", "linesStartAt1": true, "columnsStartAt1": true, "pathFormat": "path", "supportsRunInTerminalRequest": false})
	var id int
	switch mode {
	case "launch-exec":
		id = send("launch", M{"mode": "exec", "program": what, "stopOnEntry": false})
	case "launch-debug":
		id = send("launch", M{"mode": "debug", "program": what, "cwd": what})
	case "launch-test":
		id = send("launch", M{"mode": "test", "program": what, "cwd": what})
		source = what + "/main_test.go"
	case "attach":
		pid, _ := strconv.Atoi(what)
		id = send("attach", M{"mode": "local", "processId": pid})
	}
	event("initialized")
	say("it is ready for breakpoints")
	text := "total(order)"
	if mode == "launch-test" {
		text = "got :="
	}
	at := lineOf(text, source)
	points := list(call("setBreakpoints", M{"source": M{"path": source}, "breakpoints": []M{{"line": at}}}), "breakpoints")
	say("breakpoint: %v, line %v", points[0].(M)["verified"], points[0].(M)["line"])
	call("configurationDone", M{})
	reply(id)
	say("it runs")
	if mode == "launch-test" {
		g := stopped()
		call("next", M{"threadId": g})
		g = stopped()
		call("continue", M{"threadId": g})
		event("terminated")
		say("the test is over")
		call("disconnect", M{"terminateDebuggee": true})
		dlv.Wait()
		say("dlv has ended")
		return
	}
	answers := make(chan string, 1)
	go get(answers)
	g := stopped()
	locals(g)
	call("stepIn", M{"threadId": g})
	g = stopped()
	for i := 0; i < 5; i++ {
		call("next", M{"threadId": g})
		g = stopped()
	}
	call("stepOut", M{"threadId": g})
	g = stopped()
	threads := list(call("threads", M{}), "threads")
	say("several goroutines: %v, the first one: %v", len(threads) > 5, threads[0].(M)["name"])
	call("continue", M{"threadId": g})
	say("answer: %s", <-answers)
	for i := 0; i < 3; i++ {
		go get(answers)
		g = stopped()
		call("continue", M{"threadId": g})
		say("answer: %s", <-answers)
	}
	call("pause", M{"threadId": 1})
	say("stopped (%v)", event("stopped")["reason"])
	call("setBreakpoints", M{"source": M{"path": source}, "breakpoints": []M{}})
	call("disconnect", M{"terminateDebuggee": mode != "attach"})
	say("disconnected")
	dlv.Wait()
	say("dlv has ended")
	if mode == "attach" {
		go get(answers)
		say("it goes on: %s", <-answers)
	}
}
