// Starting other programs, and signals.
package main

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"os/signal"
	"strings"
	"syscall"
	"time"
)

func main() {
	if len(os.Args) > 1 {
		child()
		return
	}
	output, err := exec.Command("echo", "hello", "a b").Output()
	fmt.Printf("%q %v\n", output, err)

	command := exec.Command("sh", "-c", "tr a-z A-Z; echo $NAME >&2; exit 3")
	command.Stdin = strings.NewReader("through standard input")
	command.Env = append(os.Environ(), "NAME=value")
	command.Dir = "/usr"
	var stdout, stderr bytes.Buffer
	command.Stdout, command.Stderr = &stdout, &stderr
	err = command.Run()
	var exit *exec.ExitError
	fmt.Println(stdout.String(), strings.TrimSpace(stderr.String()), errors.As(err, &exit), exit.ExitCode())

	_, err = exec.LookPath("nosuchprogram")
	fmt.Println(err)
	fmt.Println(exec.Command("/etc/passwd").Run())

	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	fmt.Println(exec.CommandContext(ctx, "sleep", "1000").Run())

	self := exec.Command(os.Args[0], "child")
	pipe, _ := self.StdoutPipe()
	if err := self.Start(); err != nil {
		panic(err)
	}
	lines := bufio.NewScanner(pipe)
	for lines.Scan() {
		fmt.Println("child:", lines.Text())
		if lines.Text() == "ready" {
			self.Process.Signal(syscall.SIGTERM)
		}
	}
	fmt.Println(self.Wait(), self.ProcessState.ExitCode())

	usr1 := make(chan os.Signal, 1)
	signal.Notify(usr1, syscall.SIGUSR1)
	syscall.Kill(os.Getpid(), syscall.SIGUSR1)
	fmt.Println(<-usr1)

	for i := range 20 {
		if err := exec.Command("true").Run(); err != nil {
			fmt.Println(i, err)
		}
	}
	fmt.Println(syscall.Exec("/bin/echo", []string{"echo", "echo took the place of Go"}, os.Environ()))
}

func child() {
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, os.Interrupt)
	defer stop()
	fmt.Println("ready")
	<-ctx.Done()
	fmt.Println("asked to stop")
	os.Exit(4)
}
