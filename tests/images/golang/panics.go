// Errors that the CPU or the runtime notices. The first one is an access to address 0,
// which Go programs expect to become a panic.
package main

import (
	"errors"
	"fmt"
	"os"
	"runtime"
)

type node struct {
	padding [100]int
	next    *node
	value   int
}

func try(name string, action func()) {
	defer func() {
		problem := recover()
		var real runtime.Error
		if err, ok := problem.(error); ok && errors.As(err, &real) {
			fmt.Println(name+":", real)
		} else {
			fmt.Println(name+":", problem)
		}
	}()
	action()
}

//go:noinline
func zero() int { return 0 }

func down(n int) int {
	var space [100]int
	space[n%100] = n
	if n == 0 {
		return space[0]
	}
	return down(n-1) + space[n%100]
}

func main() {
	var nothing *node
	try("nil pointer", func() { fmt.Println(nothing.value) })
	try("nil write", func() { nothing.next = nothing })
	try("nil function", func() { var f func(); f() })
	try("nil map", func() { var m map[string]int; m["x"] = 1 })
	try("index", func() { fmt.Println(make([]int, 3)[zero()+5]) })
	try("division", func() { fmt.Println(1 / zero()) })
	try("conversion", func() { var x any = "text"; fmt.Println(x.(int)) })
	try("closed channel", func() { c := make(chan int); close(c); c <- 1 })
	try("own error", func() { panic(fmt.Errorf("wrapped: %w", os.ErrNotExist)) })
	fmt.Println("deep recursion", down(100_000))

	defer fmt.Println("deferred calls run")
	panic("nobody recovers")
}
