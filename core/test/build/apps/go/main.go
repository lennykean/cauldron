package main

import "fmt"

func main() {
	for n := range 5 {
		fmt.Println(n * n)
	}
}
