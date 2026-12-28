// A web server and its clients, all in this process. Go uses epoll below this.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"time"
)

func get(client *http.Client, url string) string {
	answer, err := client.Get(url)
	if err != nil {
		return err.Error()
	}
	defer answer.Body.Close()
	body, _ := io.ReadAll(answer.Body)
	return fmt.Sprint(answer.StatusCode, " ", answer.Proto, " ", strings.TrimSpace(string(body)))
}

func main() {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /hello/{name}", func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprintln(w, "hello", r.PathValue("name"))
	})
	mux.HandleFunc("POST /sum", func(w http.ResponseWriter, r *http.Request) {
		var numbers []int
		if err := json.NewDecoder(r.Body).Decode(&numbers); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		sum := 0
		for _, n := range numbers {
			sum += n
		}
		json.NewEncoder(w).Encode(map[string]int{"sum": sum})
	})
	mux.HandleFunc("/panic", func(http.ResponseWriter, *http.Request) { panic(http.ErrAbortHandler) })
	mux.HandleFunc("/slow", func(w http.ResponseWriter, r *http.Request) { <-r.Context().Done() })

	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		panic(err)
	}
	server := &http.Server{Handler: mux}
	ended := make(chan error)
	go func() { ended <- server.Serve(listener) }()
	base := "http://" + listener.Addr().String()

	fmt.Println(get(http.DefaultClient, base+"/hello/world"))
	fmt.Println(get(http.DefaultClient, base+"/missing"))
	answer, _ := http.Post(base+"/sum", "application/json", strings.NewReader("[1, 2, 39]"))
	io.Copy(os.Stdout, answer.Body)
	_, err = http.Get(base + "/panic")
	fmt.Println(errors.Is(err, io.EOF))
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	request, _ := http.NewRequestWithContext(ctx, "GET", base+"/slow", nil)
	_, err = http.DefaultClient.Do(request)
	fmt.Println(errors.Is(err, context.DeadlineExceeded))
	cancel()

	var wait sync.WaitGroup
	right := make(chan bool, 200)
	for i := range 200 {
		wait.Add(1)
		go func() {
			defer wait.Done()
			right <- get(http.DefaultClient, fmt.Sprint(base, "/hello/", i)) == fmt.Sprint("200 HTTP/1.1 hello ", i)
		}()
	}
	wait.Wait()
	close(right)
	count := 0
	for ok := range right {
		if ok {
			count++
		}
	}
	fmt.Println(count, "right answers")
	fmt.Println(server.Shutdown(context.Background()), <-ended)
	_, err = net.Dial("tcp", listener.Addr().String())
	fmt.Println(strings.HasSuffix(err.Error(), "connection refused"))

	secure := httptest.NewUnstartedServer(mux)
	secure.EnableHTTP2 = true
	secure.StartTLS()
	fmt.Println(get(secure.Client(), secure.URL+"/hello/tls"))
	secure.Close()

	addresses, err := net.DefaultResolver.LookupIP(context.Background(), "ip4", "localhost")
	fmt.Println(addresses, err)
	loopback, err := net.InterfaceByName("lo")
	fmt.Println(loopback.Flags&net.FlagLoopback != 0, err)

	path := os.TempDir() + "/go.sock"
	local, err := net.Listen("unix", path)
	if err != nil {
		panic(err)
	}
	go func() {
		connection, _ := local.Accept()
		io.Copy(connection, connection)
		connection.Close()
	}()
	connection, _ := net.Dial("unix", path)
	fmt.Fprint(connection, "over a unix socket")
	connection.(*net.UnixConn).CloseWrite()
	echo, _ := io.ReadAll(connection)
	fmt.Println(string(echo))
}
