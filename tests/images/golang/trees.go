// Binary trees, from the Computer Language Benchmarks Game: allocations and the garbage collector.
package main

import (
	"fmt"
	"sync"
)

type tree struct{ left, right *tree }

func grow(depth int) *tree {
	if depth == 0 {
		return &tree{}
	}
	return &tree{grow(depth - 1), grow(depth - 1)}
}

func (t *tree) count() int {
	if t.left == nil {
		return 1
	}
	return 1 + t.left.count() + t.right.count()
}

func main() {
	const deepest = 15
	kept := grow(deepest)
	lines := make([]string, deepest+1)
	var wait sync.WaitGroup
	for depth := 4; depth <= deepest; depth += 4 {
		wait.Add(1)
		go func() {
			defer wait.Done()
			rounds, sum := 1<<(deepest-depth+4), 0
			for range rounds {
				sum += grow(depth).count()
			}
			lines[depth] = fmt.Sprintf("%d trees of depth %d: %d", rounds, depth, sum)
		}()
	}
	wait.Wait()
	for depth := 4; depth <= deepest; depth += 4 {
		fmt.Println(lines[depth])
	}
	fmt.Println(kept.count())
}
