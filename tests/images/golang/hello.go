package main

import (
	"fmt"
	"os"
	"runtime"
)

func main() {
	fmt.Println("hello from Go", runtime.GOOS, runtime.GOARCH, os.Args[1:])
}
