// Goroutines, channels and timers. The runtime spreads them over threads, and
// interrupts those that run for too long with a signal.
package main

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"sync/atomic"
	"time"
)

func main() {
	jobs, results := make(chan int), make(chan int, 10)
	var workers sync.WaitGroup
	for range 4 {
		workers.Add(1)
		go func() {
			defer workers.Done()
			for job := range jobs {
				results <- job * job
			}
		}()
	}
	go func() {
		for i := range 100 {
			jobs <- i
		}
		close(jobs)
		workers.Wait()
		close(results)
	}()
	sum := 0
	for result := range results {
		sum += result
	}
	fmt.Println("squares", sum)

	var counter atomic.Int64
	var mutex sync.Mutex
	numbers := map[int]int{}
	var many sync.WaitGroup
	for i := range 10_000 {
		many.Add(1)
		go func() {
			defer many.Done()
			counter.Add(1)
			mutex.Lock()
			numbers[i%10]++
			mutex.Unlock()
		}()
	}
	many.Wait()
	fmt.Println("counted", counter.Load(), numbers)

	ping, pong := make(chan int), make(chan int)
	go func() {
		for n := range ping {
			pong <- n + 1
		}
		close(pong)
	}()
	n := 0
	for range 50_000 {
		ping <- n
		n = <-pong
	}
	close(ping)
	fmt.Println("ping-pong", n)

	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	select {
	case <-ctx.Done():
		fmt.Println(ctx.Err(), errors.Is(ctx.Err(), context.DeadlineExceeded))
	case <-time.After(time.Minute):
		fmt.Println("too late")
	}

	ticker := time.NewTicker(5 * time.Millisecond)
	for range 3 {
		<-ticker.C
	}
	ticker.Stop()
	fmt.Println("three ticks")

	// This one never calls a function, so only a signal can stop it for the garbage collector.
	var stop atomic.Bool
	go func() {
		for i := 0; !stop.Load(); i++ {
		}
	}()
	go func() {
		for {
		}
	}()
	time.Sleep(20 * time.Millisecond)
	garbage := make([][]byte, 0)
	for i := range 2000 {
		garbage = append(garbage[len(garbage)/2:], make([]byte, 10_000+i))
	}
	stop.Store(true)
	fmt.Println("collected", len(garbage) > 0)

	var once sync.Once
	for range 3 {
		once.Do(func() { fmt.Println("once") })
	}
	select {
	case value, open := <-pong:
		fmt.Println(value, open)
	default:
		fmt.Println("nothing")
	}
}
