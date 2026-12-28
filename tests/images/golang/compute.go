// Tight loops: integers, floating point, memory, and hashes with special instructions.
package main

import (
	"crypto/sha256"
	"fmt"
	"hash/crc32"
	"math"
	"sort"
	"strings"
)

func main() {
	hash := uint32(0)
	for i := range uint32(100_000_000) {
		hash = hash*31 + i
	}
	fmt.Println(hash)

	const size = 200
	a, b, c := [size][size]float64{}, [size][size]float64{}, [size][size]float64{}
	for i := range size {
		for j := range size {
			a[i][j], b[i][j] = float64(i+j), 1/float64(i+j+1)
		}
	}
	for i := range size {
		for j := range size {
			for k := range size {
				c[i][j] += a[i][k] * b[k][j]
			}
		}
	}
	fmt.Printf("%.6f %.6f\n", c[size-1][size-1], math.Sqrt(c[0][0]))

	data := make([]byte, 32<<20)
	for i := range data {
		data[i] = byte(i * 7)
	}
	fmt.Printf("%x %08x\n", sha256.Sum256(data), crc32.ChecksumIEEE(data))

	words := map[string]int{}
	for i := range 300_000 {
		words[strings.Repeat("x", i%10)+fmt.Sprint(i%1000)]++
	}
	keys := make([]string, 0, len(words))
	for key := range words {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	fmt.Println(len(keys), keys[0], words[keys[0]])
}
