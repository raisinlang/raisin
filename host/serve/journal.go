// Where a server keeps its events, if --journal doesn't say, and that no other one
// keeps its own there (EXTENSIONS.md, "Serving reactive programs").
package main

import (
	"os"
	"strings"
)

// journalOf is the journal of a server, or of a command about one: given is
// --journal's value, "" if there was none, and program the program, or "". A program's
// own is beside it, with its name. "": there is none (--journal=none, or no program).
//
// One that only plays (--mode=play) doesn't begin the program's own, as no release
// could be made from it then: without one to copy, it has another, FILE.play.
func journalOf(given, program string, plays bool) string {
	if given == "none" {
		return ""
	} else if given != "" || program == "" {
		return given
	}
	journal := strings.TrimSuffix(program, ".ray") + ".journal"
	if plays && !begun(journal) {
		return journal + ".play"
	}
	return journal
}

// begun says whether there are events in journal, or its groups.
func begun(journal string) bool {
	for _, end := range []string{"", ".snapshot", ".groups"} {
		if _, err := os.Stat(journal + end); err == nil {
			return true
		}
	}
	return false
}

// sayJournal says where the events are kept, when that begins and nobody said where.
func sayJournal(given, journal string) {
	if given == "" && journal != "" && !begun(journal) {
		say("the events are kept in %s (--journal=none: nowhere)", journal)
	}
}

// journalLock is this server's lock on its journal, FILE.lock, or nil. Its
// program holds it too, which may take a moment longer to end.
var journalLock *os.File

// lockJournal has this server be the only one with that journal, or fails.
func lockJournal(journal string) (err error) {
	journalLock, err = lockFile(journal + ".lock")
	return err
}

// withLock is the files that a process is to hold for as long as it writes the journal.
func withLock(files ...*os.File) []*os.File {
	if journalLock != nil {
		files = append(files, journalLock)
	}
	return files
}
