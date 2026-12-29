//go:build unix

package main

import "syscall"

// diskSpace is how many bytes are free for this user on the disk of dir, and
// how many it has; -1: unknown.
func diskSpace(dir string) (free, total int64) {
	var st syscall.Statfs_t
	if err := syscall.Statfs(dir, &st); err != nil {
		return -1, -1
	}
	return int64(st.Bavail) * int64(st.Bsize), int64(st.Blocks) * int64(st.Bsize)
}
