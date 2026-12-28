// Files, environment and time.
package main

import (
	"bufio"
	"compress/gzip"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"syscall"
	"text/template"
	"time"
)

type person struct {
	Name string            `json:"name"`
	Age  int               `json:"age,omitempty"`
	Tags map[string]string `json:"tags"`
}

func must[T any](value T, err error) T {
	if err != nil {
		panic(err)
	}
	return value
}

func main() {
	folder := must(os.MkdirTemp("", "files"))
	defer os.RemoveAll(folder)
	must(0, os.Chdir(folder))

	must(0, os.WriteFile("text", []byte("one\ntwo\nthree\n"), 0o640))
	file := must(os.OpenFile("text", os.O_APPEND|os.O_RDWR, 0))
	must(file.WriteString("four\n"))
	must(file.Seek(0, io.SeekStart))
	lines := 0
	for scanner := bufio.NewScanner(file); scanner.Scan(); lines++ {
	}
	info := must(file.Stat())
	fmt.Println(lines, info.Size(), info.Mode(), info.Name())
	fmt.Println(syscall.Flock(int(file.Fd()), syscall.LOCK_EX|syscall.LOCK_NB), file.Close())

	must(0, os.MkdirAll("a/b", 0o755))
	must(0, os.Rename("text", "a/b/moved"))
	must(0, os.Symlink("b/moved", "a/link"))
	must(0, filepath.WalkDir(".", func(path string, entry fs.DirEntry, err error) error {
		fmt.Print(path, " ", entry.Type(), "; ")
		return err
	}))
	fmt.Println()
	_, err := os.Open("missing")
	fmt.Println(err, errors.Is(err, fs.ErrNotExist))
	fmt.Println(os.Mkdir("a", 0o755), os.Remove("a"))
	when := time.Date(2024, 2, 29, 12, 0, 0, 500, time.UTC)
	must(0, os.Chtimes("a/link", when, when))
	fmt.Println(must(os.Stat("a/b/moved")).ModTime().UTC(), must(os.Readlink("a/link")))

	// Two megabytes through compression and back.
	packed := must(os.Create("data.gz"))
	writer := gzip.NewWriter(packed)
	sum := sha256.New()
	for i := range 200_000 {
		fmt.Fprintf(io.MultiWriter(writer, sum), "line %d\n", i)
	}
	must(0, writer.Close())
	must(0, packed.Close())
	reader := must(gzip.NewReader(must(os.Open("data.gz"))))
	again := sha256.New()
	fmt.Println(must(io.Copy(again, reader)), fmt.Sprintf("%x", sum.Sum(nil)) == fmt.Sprintf("%x", again.Sum(nil)))

	text := must(json.Marshal(person{"Ann", 30, map[string]string{"b": "2", "a": "ä"}}))
	var back person
	must(0, json.Unmarshal(text, &back))
	fmt.Println(string(text), back)
	fmt.Println(regexp.MustCompile(`(\w+)@(\w+)`).ReplaceAllString("ann@example bob@test", "$2 at $1"))
	must(0, template.Must(template.New("").Parse("{{range .}}<{{.}}>{{end}}\n")).Execute(os.Stdout, []int{1, 2, 3}))
	words := strings.Fields("the quick brown fox")
	sort.Strings(words)
	fmt.Println(words, strings.ToUpper("äöü"), len("日本語"), []rune("日本語")[1])
	fmt.Println(os.Getenv("HOME"), len(os.Environ()) > 2, must(os.Hostname()), must(os.Getwd()) == folder, os.Getuid())
	fmt.Println(time.Unix(0, 0).UTC(), time.Duration(90)*time.Minute, must(time.Parse(time.RFC3339, "2024-01-02T03:04:05Z")).Weekday())
}
