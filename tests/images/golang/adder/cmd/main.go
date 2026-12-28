package main

import (
	"fmt"
	"os"
	"strconv"

	"example.com/adder"
)

func main() {
	numbers := []int{}
	for _, argument := range os.Args[1:] {
		n, _ := strconv.Atoi(argument)
		numbers = append(numbers, n)
	}
	fmt.Println(adder.Add(numbers...))
	fmt.Printf("%s has the wrong type\n", 5)
}
