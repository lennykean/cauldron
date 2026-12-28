// Package adder is only here to be tested.
package adder

// Add returns the sum.
func Add(numbers ...int) int {
	sum := 0
	for _, n := range numbers {
		sum += n
	}
	return sum
}
