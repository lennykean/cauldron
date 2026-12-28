package main

import (
	"fmt"
	"log"
	"net/http"
	"os"
	"sync/atomic"
	"syscall"
	"time"
)

type Order struct {
	Number int
	Items  []string
}

var beats atomic.Int64

func beat(name string) {
	for {
		beats.Add(1)
		time.Sleep(20 * time.Millisecond)
	}
}

func total(order Order) int {
	sum := 0
	for _, item := range order.Items {
		sum += len(item)
	}
	return sum * order.Number
}

func serve(w http.ResponseWriter, r *http.Request) {
	order := Order{Number: 3, Items: []string{"pot", r.URL.Query().Get("item")}}
	price := total(order)
	fmt.Fprintf(w, "order %d costs %d, beats %v\n", order.Number, price, beats.Load() > 0)
}

func main() {
	// Where Yama only lets parents debug a program, it has to say that others may, too:
	// prctl(PR_SET_PTRACER, PR_SET_PTRACER_ANY).
	syscall.Syscall(syscall.SYS_PRCTL, 0x59616d61, ^uintptr(0), 0)
	for _, name := range []string{"one", "two", "three"} {
		go beat(name)
	}
	http.HandleFunc("/", serve)
	// As process 1 of a container, it would ignore SIGTERM.
	http.HandleFunc("/stop", func(http.ResponseWriter, *http.Request) { os.Exit(0) })
	log.Fatal(http.ListenAndServe(":8080", nil))
}
