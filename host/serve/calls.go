// The calls that the program made to other servers, kept beside its journal
// (FILE.calls), so that one that was cut off when the server ended isn't
// lost without a word: the next start tells the program that it failed
// (EXTENSIONS.md, "gRPC").
package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
)

// callRecord is a line of FILE.calls. The first says which release of the
// program (journal/recording.ray) made the calls.
type callRecord struct {
	Release *string `json:"release,omitempty"`
	Call    string  `json:"call,omitempty"` // the method called
	ID      any     `json:"id,omitempty"`
	Value   any     `json:"value,omitempty"`
	Known   string  `json:"known,omitempty"` // the key of a call that is over, or was there at the start
	// the key of a call whose reply came: it is over, unless the reply was
	// to be the journal's next line, at At, and isn't there
	Done string `json:"done,omitempty"`
	// (that + 1; 0: no line). Of a known one too: restoring a backup up to
	// an earlier event goes by it (journal/backup.ray)
	At int64 `json:"at,omitempty"`
}

type madeCall struct {
	name  string
	id, v any
}

// callLog is FILE.calls. Used under the lock (grpcHost.mu). A nil one, of
// a server without a journal, keeps nothing.
type callLog struct {
	path, journal string
	f             *os.File
	release       string              // of the calls in the file
	known         map[string]bool     // every call made, by key
	replied       map[string]int64    // where the replies of those are (callRecord.At)
	open          map[string]madeCall // those that had no reply
	order         []string            // their keys, in order
}

// callKey tells a call from the others: by its id in the program, or, if it
// has none, its value (as serve/grpc.ray's _seen).
func callKey(name string, id, v any) string {
	k := []any{name, id}
	if id == nil {
		k = append(k, v)
	}
	data, _ := json.Marshal(k)
	return string(data)
}

// readCalls reads the calls recorded for the journal, before the program
// starts (which may write to the journal).
func readCalls(journal string) (*callLog, error) {
	c := &callLog{path: journal + ".calls", journal: journal, known: map[string]bool{}, replied: map[string]int64{}, open: map[string]madeCall{}}
	data, err := os.ReadFile(c.path)
	if os.IsNotExist(err) {
		return c, nil
	} else if err != nil {
		return nil, err
	}
	at, err := validSize(journal)
	if err != nil {
		return nil, err
	}
	lines := bytes.SplitAfter(data, []byte("\n"))
	for i, line := range lines {
		if !bytes.HasSuffix(line, []byte("\n")) {
			break // (cut short)
		}
		v, err := decode(line)
		r, ok := v.(map[string]any)
		if err != nil || !ok {
			return nil, fmt.Errorf("%s:%d: not a record of calls", c.path, i+1)
		}
		text := func(name string) string { s, _ := r[name].(string); return s }
		switch {
		case text("call") != "":
			c.opened(madeCall{text("call"), r["id"], r["value"]})
		case text("known") != "":
			c.known[text("known")] = true
			c.repliedAt(text("known"), r["at"], at)
		case text("done") != "":
			// (only the last can have been cut off before its reply was
			// journaled: they are written one at a time)
			n, _ := r["at"].(json.Number)
			c.repliedAt(text("done"), n, at)
			last := i+1 == len(lines) || len(lines[i+1]) == 0
			if !last || string(n) != fmt.Sprint(at+1) {
				delete(c.open, text("done"))
			}
		default:
			c.release = text("release")
		}
	}
	return c, nil
}

// repliedAt notes where the reply of a call is, if it is in the journal, of
// size bytes. (If it isn't, it was in one that a rollback put aside.)
func (c *callLog) repliedAt(key string, at any, size int64) {
	n, _ := at.(json.Number)
	if v, err := n.Int64(); err == nil && v > 0 && v <= size {
		c.replied[key] = v
	}
}

func (c *callLog) opened(m madeCall) {
	k := callKey(m.name, m.id, m.v)
	c.known[k] = true
	if _, again := c.open[k]; !again {
		c.order = append(c.order, k)
	}
	c.open[k] = m
}

// validSize is the length of the journal's lines (0 if there is none).
func validSize(journal string) (int64, error) {
	f, err := os.Open(journal)
	if os.IsNotExist(err) {
		return 0, nil
	} else if err != nil {
		return 0, err
	}
	defer f.Close()
	end, err := f.Seek(0, io.SeekEnd)
	if err != nil {
		return 0, err
	}
	buf := make([]byte, 1<<16)
	for end > 0 {
		n := min(end, int64(len(buf)))
		if _, err := f.ReadAt(buf[:n], end-n); err != nil {
			return 0, err
		}
		if k := bytes.LastIndexByte(buf[:n], '\n'); k >= 0 {
			return end - n + int64(k) + 1, nil
		}
		end -= n
	}
	return 0, nil
}

// begin writes the file anew, once the program runs: members are its calls
// now. One that the same release made, and that was never recorded, was cut
// off before it was sent. (Another release may have made it from old events:
// it is none.) Returns the calls that were cut off.
func (c *callLog) begin(members []madeCall) ([]madeCall, error) {
	if c == nil {
		return nil, nil
	}
	release := releaseNow(c.journal)
	same := release != "" && release == c.release
	c.release = release
	now := map[string]bool{}
	for _, m := range members {
		k := callKey(m.name, m.id, m.v)
		now[k] = true
		if same && !c.known[k] {
			c.opened(m)
		}
		c.known[k] = true
	}
	tmp, err := os.Create(c.path + ".tmp")
	if err != nil {
		return nil, err
	}
	defer tmp.Close()
	w := bufio.NewWriter(tmp)
	enc := json.NewEncoder(w)
	enc.Encode(callRecord{Release: &release})
	cut := c.cut()
	for _, m := range cut {
		enc.Encode(callRecord{Call: m.name, ID: m.id, Value: m.v})
	}
	for k := range c.known {
		if _, open := c.open[k]; !open && now[k] {
			enc.Encode(callRecord{Known: k, At: c.replied[k]})
		} else if !open {
			delete(c.known, k) // (the program has forgotten it)
			delete(c.replied, k)
		}
	}
	if err := w.Flush(); err != nil {
		return nil, err
	}
	if err := tmp.Sync(); err != nil {
		return nil, err
	}
	if err := os.Rename(tmp.Name(), c.path); err != nil {
		return nil, err
	}
	syncDir(c.path)
	if c.f != nil {
		c.f.Close()
	}
	c.f, err = os.OpenFile(c.path, os.O_WRONLY|os.O_APPEND, 0)
	return cut, err
}

// called notes a call that is about to be made. It isn't synced to the
// disk: a call that isn't recorded, though the program has it, was cut off
// all the same.
func (c *callLog) called(m madeCall) {
	if c == nil {
		return
	}
	c.opened(m)
	c.write(callRecord{Call: m.name, ID: m.id, Value: m.v})
}

// isOpen says whether the call with that key had no reply yet.
func (c *callLog) isOpen(key string) bool {
	_, open := c.open[key]
	return open
}

// cut is the calls that had no reply yet, in order.
func (c *callLog) cut() []madeCall {
	var out []madeCall
	for _, k := range c.order {
		if m, ok := c.open[k]; ok {
			out = append(out, m)
		}
	}
	return out
}

// over notes that the call with that key was replied to, or failed. told: the program is
// given that, the journal's next line.
func (c *callLog) over(key string, told bool) {
	if c == nil {
		return
	}
	r := callRecord{Done: key}
	if told {
		at, err := validSize(c.journal)
		if err != nil {
			fmt.Fprintln(os.Stderr, "raisinserve: calls:", err)
		}
		r.At = at + 1
		c.replied[key] = r.At
	}
	delete(c.open, r.Done)
	c.write(r)
	if c.f != nil {
		if err := c.f.Sync(); err != nil {
			fmt.Fprintln(os.Stderr, "raisinserve: calls:", err)
		}
	}
	if len(c.order) > 2*len(c.open)+64 {
		left := c.order[:0]
		for _, k := range c.order {
			if _, open := c.open[k]; open {
				left = append(left, k)
			}
		}
		c.order = left
	}
}

func (c *callLog) write(r callRecord) {
	if c.f == nil {
		return // (the program isn't running yet: begin writes it)
	}
	data, err := json.Marshal(r)
	if err == nil {
		_, err = c.f.Write(append(data, '\n'))
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "raisinserve: calls:", err)
	}
}

// currentRelease reads the record (journal/recording.ray) of the journal's current
// release into rec, and returns its number; "" if there is none.
func currentRelease(journal string, rec any) string {
	n, err := os.ReadFile(filepath.Join(journal+".releases", "current"))
	if err != nil {
		return ""
	}
	n = bytes.TrimSpace(n)
	data, err := os.ReadFile(filepath.Join(journal+".releases", string(n), "release.json"))
	if err != nil || json.Unmarshal(data, rec) != nil {
		return ""
	}
	return string(n)
}

// releaseNow is the id of the journal's current release, or "".
func releaseNow(journal string) string {
	var rec struct{ ID string }
	n := currentRelease(journal, &rec)
	if n == "" || rec.ID == "" {
		return ""
	}
	return n + " " + rec.ID
}

// readsClock says whether the journal's current release read the clock when
// it started.
func readsClock(journal string) bool {
	var rec struct{ Clock []any }
	return currentRelease(journal, &rec) != "" && len(rec.Clock) > 0
}
