//go:build unix

package main

import (
	"fmt"
	"os"
	"syscall"
	"time"
)

// yieldTo has process pid, just started, give way to others that need the
// processor.
func yieldTo(pid int) { syscall.Setpriority(syscall.PRIO_PROCESS, pid, 5) }

// ownGroup has a process that is started not get the terminal's signals.
func ownGroup() *syscall.SysProcAttr { return &syscall.SysProcAttr{Setpgid: true} }

// lockFile opens the file at path once no other process has it: the last
// server's program may take a moment to end after it. The lock lasts as long
// as this process, or one that is given the file, does.
func lockFile(path string) (*os.File, error) {
	f, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, err
	}
	for i := range 100 {
		if i == 10 {
			say("%s: waiting for the server that has it to end", path)
		}
		if err = syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err == nil {
			return f, nil
		}
		time.Sleep(100 * time.Millisecond)
	}
	f.Close()
	return nil, fmt.Errorf("%s: another server runs with this journal (%v)", path, err)
}
