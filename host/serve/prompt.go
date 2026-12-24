// The admin's prompt (/admin/ask: serve/prompt.ray): each question is
// answered by a process of its own (host/ask.mjs), while the program and the
// server go on.
package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"sync"
	"time"
)

// questionTime is when a question's process is ended if it didn't do so
// itself: its own limits (host/ask.mjs) come to less.
const questionTime = 150 * time.Second

// prompt answers one question at a time.
type prompt struct {
	mu sync.Mutex
}

// ask has a question answered: job is what host/ask.mjs is given (JSON),
// and so is what it returns. It ends if ctx does (the one who asked has gone).
func (p *prompt) ask(ctx context.Context, askMjs, job string) json.RawMessage {
	failed := func(why string) json.RawMessage {
		data, _ := json.Marshal(map[string]string{"error": why})
		return data
	}
	if !p.mu.TryLock() {
		return failed("another question is being answered: try again when it is done")
	}
	defer p.mu.Unlock()
	ctx, cancel := context.WithTimeout(ctx, questionTime)
	defer cancel()
	cmd := exec.CommandContext(ctx, "node", askMjs)
	cmd.Stdin = strings.NewReader(job)
	cmd.Stderr = os.Stderr
	// (it ends itself with a signal: what counts is whether it gave an answer)
	out, err := cmd.Output()
	if out = bytes.TrimSpace(out); json.Valid(out) {
		return out
	}
	return failed(fmt.Sprintf("the question's process ended without an answer (%v)", err))
}
