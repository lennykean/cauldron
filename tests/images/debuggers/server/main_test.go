package main

import "testing"

func TestTotal(t *testing.T) {
	got := total(Order{Number: 2, Items: []string{"a", "bcd"}})
	if got != 8 {
		t.Fatalf("got %d", got)
	}
}
