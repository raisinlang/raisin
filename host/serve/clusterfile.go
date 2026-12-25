// The file raisin-cluster, which each server of a cluster (cluster.go) has beside its
// program: where the others are, and the key that lets a server in.
package main

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"slices"
	"strings"
)

const clusterFileName = "raisin-cluster"

// clusterFile is what the file at path says.
type clusterFile struct {
	path string
	join []string // where to ask: HOST:PORT
	key  []byte   // nil: there is none yet
}

// readClusterFile reads the file at path; one that isn't there says nothing.
func readClusterFile(path string) (*clusterFile, error) {
	f := &clusterFile{path: path}
	data, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return f, nil
	} else if err != nil {
		return nil, err
	}
	for i, line := range strings.Split(string(data), "\n") {
		line, _, _ = strings.Cut(line, "#")
		if line = strings.TrimSpace(line); line == "" {
			continue
		}
		bad := func(err error) error { return fmt.Errorf("%s:%d: %v", path, i+1, err) }
		name, v, _ := strings.Cut(line, "=")
		switch v = strings.TrimSpace(v); strings.TrimSpace(name) {
		case "join":
			if f.join, err = addressList(v); err != nil {
				return nil, bad(fmt.Errorf("join: %v", err))
			}
		case "secret":
			if f.key, err = hex.DecodeString(v); err != nil || len(f.key) < 16 {
				return nil, bad(errors.New("secret: not one that raisinserve made"))
			}
		default:
			return nil, bad(errors.New("want join = HOST:PORT or secret = ..."))
		}
	}
	return f, nil
}

// addressList reads HOST:PORT,...
func addressList(text string) ([]string, error) {
	var out []string
	for _, a := range strings.Split(text, ",") {
		a = strings.TrimSpace(a)
		if _, _, err := net.SplitHostPort(a); err != nil {
			return nil, fmt.Errorf("want HOST:PORT,...: %v", err)
		}
		out = append(out, a)
	}
	return out, nil
}

// found gives a cluster its key, and writes the file.
func (f *clusterFile) found() error {
	f.key = make([]byte, 32)
	rand.Read(f.key)
	was, err := os.ReadFile(f.path)
	if errors.Is(err, os.ErrNotExist) {
		was = []byte("# Where the servers of this cluster are: one, or several (HOST:PORT,HOST:PORT)\n" +
			"join = " + strings.Join(f.join, ",") + "\n")
	} else if err != nil {
		return err
	}
	text := strings.TrimRight(string(was), "\n") + "\n\n" +
		"# What lets a server in. Each has the same. Show it to nobody, and leave it as it is.\n" +
		"secret = " + hex.EncodeToString(f.key) + "\n"
	return writeSynced(f.path, []byte(text)) // (made 0600)
}

// clusterFileOf is the path of the file for the program that args end with, or, if
// they have none, of the one in this directory.
func clusterFileOf(args []string) string {
	if len(args) > 0 {
		return filepath.Join(filepath.Dir(args[len(args)-1]), clusterFileName)
	}
	return clusterFileName
}

// inCluster says whether a server that is given args, none of them about
// groups, is one of a cluster since its program has the file beside it. Not one that only
// plays, nor what is done to a journal.
func inCluster(args []string) bool {
	i := slices.IndexFunc(args, func(a string) bool { return !strings.HasPrefix(a, "--") })
	if i < 0 || i != len(args)-1 {
		return false
	}
	for _, a := range args[:i] {
		name, _, _ := strings.Cut(a, "=")
		if a == "--mode=play" || slices.Contains([]string{"--group", "--rollback", "--upgrade", "--backup", "--restore", "--until"}, name) {
			return false
		}
	}
	_, err := os.Stat(clusterFileOf(args[i:]))
	return err == nil
}
