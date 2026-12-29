//go:build !unix

package main

func diskSpace(dir string) (free, total int64) { return -1, -1 }
