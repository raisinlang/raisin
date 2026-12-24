//go:build !unix

package main

import "os"

func yieldTo(pid int) {}

// lockFile opens the file at path (there is no lock here: lock_unix.go).
func lockFile(path string) (*os.File, error) {
	return os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0o600)
}
