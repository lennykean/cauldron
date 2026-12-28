package adder

import (
	"fmt"
	"testing"
)

func TestAdd(t *testing.T) {
	for _, test := range []struct {
		numbers []int
		want    int
	}{{nil, 0}, {[]int{1, 2, 39}, 42}} {
		t.Run(fmt.Sprint(test.numbers), func(t *testing.T) {
			if got := Add(test.numbers...); got != test.want {
				t.Errorf("got %d", got)
			}
		})
	}
}

func TestWrong(t *testing.T) {
	if Add(2, 2) != 5 {
		t.Error("2 + 2 is not 5")
	}
}

func ExampleAdd() {
	fmt.Println(Add(1, 1))
	// Output: 2
}
