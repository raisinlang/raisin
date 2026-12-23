// Command raisinserve serves a reactive program over HTTP
// (EXTENSIONS.md, "Serving reactive programs").
//
// Usage: raisinserve [--addr=HOST:PORT] [--templates=DIR] [--journal=FILE]
//
//	[compiler options] <program.ray>
//
// It is net/http and little else: every request is answered by handle() in
// serve/serve.ray, which is where the routes, the forms and the templates
// are. serve.ray is compiled to Wasm (serve/main.ray is the program) and
// run by Node (host/serve_node.mjs, a child process, ray.go), which asks
// this process what serve/host.ray can't do itself: the time, the keys
// (auth.go), and the reactive program, another child process (node
// host/run.mjs), whose standard input it writes and whose output it reads.
//
// Options:
//
//	--addr=HOST:PORT   where to listen (default localhost:8080)
//	--templates=DIR    where the HTML templates are (default: next to the program)
//	--journal=FILE     host/run.mjs's: the program's input is kept in FILE,
//	                   and replayed when it starts again (and the admin's
//	                   history of changes in FILE.history)
//	--root=DIR         the raisin checkout (default: the parent of this
//	                   binary's directory)
//	--now=TEXT         the time given to every request, instead of the clock's
//	--addr=unix:PATH   listen on a Unix socket instead (for a reverse proxy)
//	--proxy            behind a reverse proxy (nginx, Caddy): take the
//	                   host and scheme from its X-Forwarded-Host and
//	                   X-Forwarded-Proto headers (only with a proxy that
//	                   sets them: a client could send its own)
//	--secret=FILE      the key that signs session cookies (made if there is
//	                   none; default: the journal's name + ".secret", or,
//	                   without a journal, a key for this run only)
//	--descriptor_set=FILE  a binary FileDescriptorSet: the program's proto
//	                   module's (as host/run.mjs's), and the services for gRPC
//	--grpc=HOST:PORT   serve the methods the program answers over gRPC
//	                   (serve/grpc.ray; EXTENSIONS.md, "gRPC")
//	--grpc_target=[SERVICE=]HOST:PORT  where to call SERVICE's methods
//	                   (without SERVICE: any service's); repeatable
//	--grpc_timeout=DURATION  how long a call, or a request's answer, may
//	                   take (default 30s)
//	--addr=none        serve no HTTP (gRPC only)
//	--shards=N         host/run.mjs's: run the program partitioned by key,
//	                   in N + 1 copies at once (EXTENSIONS.md, "Partitions")
//	--globalreassign, --recursion, --starlarkcompat
//	                   the compiler's
package main

import (
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"google.golang.org/grpc"
)

func main() {
	addr := "localhost:8080"
	templates, root, now := "", "", ""
	descriptorSet, grpcAddr := "", ""
	secret, journal := "", ""
	shards := false
	proxy := false // behind a reverse proxy: trust its X-Forwarded-* headers
	targets := map[string]string{}
	timeout := 30 * time.Second
	run := []any{}
	args := os.Args[1:]
	for ; len(args) > 0 && strings.HasPrefix(args[0], "--"); args = args[1:] {
		a := args[0]
		switch {
		case strings.HasPrefix(a, "--addr="):
			addr = strings.TrimPrefix(a, "--addr=")
		case strings.HasPrefix(a, "--templates="):
			templates = strings.TrimPrefix(a, "--templates=")
		case strings.HasPrefix(a, "--root="):
			root = strings.TrimPrefix(a, "--root=")
		case strings.HasPrefix(a, "--now="):
			now = strings.TrimPrefix(a, "--now=")
		case strings.HasPrefix(a, "--descriptor_set="):
			descriptorSet = strings.TrimPrefix(a, "--descriptor_set=")
			run = append(run, a)
		case strings.HasPrefix(a, "--grpc="):
			grpcAddr = strings.TrimPrefix(a, "--grpc=")
		case strings.HasPrefix(a, "--grpc_target="):
			t := strings.TrimPrefix(a, "--grpc_target=")
			svc, addr, found := strings.Cut(t, "=")
			if !found {
				svc, addr = "", t
			}
			targets[svc] = addr
		case strings.HasPrefix(a, "--grpc_timeout="):
			d, err := time.ParseDuration(strings.TrimPrefix(a, "--grpc_timeout="))
			if err != nil {
				fmt.Fprintln(os.Stderr, "raisinserve:", err)
				os.Exit(2)
			}
			timeout = d
		case a == "--proxy":
			proxy = true
		case strings.HasPrefix(a, "--secret="):
			secret = strings.TrimPrefix(a, "--secret=")
		case strings.HasPrefix(a, "--journal="):
			journal = strings.TrimPrefix(a, "--journal=")
			run = append(run, a, "--savestate") // (a restart needn't replay it all)
		case a == "--globalreassign", a == "--recursion", a == "--starlarkcompat":
			run = append(run, a)
		case strings.HasPrefix(a, "--shards="):
			shards = true
			run = append(run, a)
		default:
			fmt.Fprintln(os.Stderr, "raisinserve: unknown option", a)
			os.Exit(2)
		}
	}
	if len(args) != 1 {
		fmt.Fprintln(os.Stderr, "usage: raisinserve [--addr=HOST:PORT|none] [--templates=DIR] [--journal=FILE] [--shards=N] [--descriptor_set=FILE [--grpc=HOST:PORT] [--grpc_target=[SERVICE=]HOST:PORT]...] [compiler options] <program.ray>")
		os.Exit(2)
	}
	program := args[0]
	if templates == "" {
		templates = filepath.Dir(program)
	}
	if root == "" {
		exe, err := os.Executable()
		if err != nil {
			fmt.Fprintln(os.Stderr, "raisinserve:", err)
			os.Exit(2)
		}
		root = filepath.Dir(filepath.Dir(exe))
	}
	// The program is type checked first (node host/typecheck.mjs, with
	// the templates' forms and the descriptor set), and not served if it
	// has type errors; there is no way around it, as in host/run.mjs.
	// This checks it as written, for the errors to name it; run.mjs then
	// checks the program derived from it (serve.ray's start), which it
	// runs, with the same forms (cached: a second check is quick).
	run = append(run, "--forms="+templates)
	{
		argv := []string{filepath.Join(root, "host", "typecheck.mjs"), "--print", "--forms=" + templates}
		if descriptorSet != "" {
			argv = append(argv, "--descriptor_set="+descriptorSet)
		}
		cmd := exec.Command("node", append(argv, program)...)
		cmd.Stderr = os.Stderr
		if err := cmd.Run(); err != nil {
			if _, ok := err.(*exec.ExitError); !ok {
				fmt.Fprintln(os.Stderr, "raisinserve: type check:", err)
				os.Exit(1)
			}
			fmt.Fprintln(os.Stderr, "raisinserve: not serving: the program has type errors")
			os.Exit(1)
		}
	}

	prog := &child{}
	// now(): seconds since 1970 (UTC; Unix time), the program's time (see
	// serve.ray's tick and EXTENSIONS.md, "Time")
	fixed, fixedErr := time.Parse(time.RFC3339, now) // (--now: the clock stands still, for tests)
	nowFn := func() float64 {
		if now != "" && fixedErr == nil {
			return float64(fixed.UnixNano()) / 1e9
		}
		return float64(time.Now().UnixNano()) / 1e9
	}
	// the key that signs session cookies: --secret's file, else one next
	// to the journal (so that sessions outlast a restart, as the data
	// does), else one for this run
	if secret == "" && journal != "" {
		secret = journal + ".secret"
	}
	sig, err := newSigner(secret)
	if err != nil {
		fmt.Fprintln(os.Stderr, "raisinserve:", err)
		os.Exit(1)
	}
	sv, err := startServeRay(root, answers(prog, nowFn, sig))
	if err != nil {
		fmt.Fprintln(os.Stderr, "raisinserve:", err)
		prog.stop()
		os.Exit(1)
	}
	die := func(err error) {
		fmt.Fprintln(os.Stderr, "raisinserve:", err)
		prog.stop()
		sv.stop()
		os.Exit(1)
	}

	// gRPC: the methods of the descriptor set's services that the program
	// serves and calls (serve/grpc.ray's plan)
	var g *grpcHost
	extra := []any{}
	var grpcPlan any
	if grpcAddr != "" || len(targets) > 0 {
		if descriptorSet == "" {
			die(fmt.Errorf("--grpc and --grpc_target need --descriptor_set=FILE, for the services"))
		}
		files, err := readPool(descriptorSet)
		if err != nil {
			die(err)
		}
		g = &grpcHost{sv: sv, byName: map[string]*method{}, served: map[string]*method{}, waiting: map[string][]chan answer{},
			conns: map[string]*grpc.ClientConn{}, targets: targets, timeout: timeout}
		ms := []any{}
		all := map[string]*method{}
		for _, m := range methods(files) {
			all[m.path] = m
			ms = append(ms, map[string]any{"name": m.name, "path": m.path, "service": m.service, "streaming": m.streaming})
		}
		grpcPlan, err = g.call("plan", program, ms, targets)
		if err != nil {
			die(err)
		}
		pd, _ := grpcPlan.(map[string]any)
		if es := listOf(pd["errors"]); len(es) > 0 {
			for _, e := range es {
				fmt.Fprintln(os.Stderr, "raisinserve: grpc:", e)
			}
			prog.stop()
			sv.stop()
			os.Exit(1)
		}
		for _, role := range []string{"served", "called"} {
			for _, m := range listOf(pd[role]) {
				md, _ := m.(map[string]any)
				ps, _ := md["path"].(string)
				g.byName[all[ps].name] = all[ps]
				if role == "served" {
					g.served[ps] = all[ps]
				}
			}
		}
		if x := listOf(pd["extra"]); x != nil {
			extra = x
		}
		if grpcAddr != "" && len(listOf(pd["served"])) == 0 {
			die(fmt.Errorf("--grpc: the program serves no method of the descriptor set's services (it would define <Method>_response)"))
		}
	}

	// Listen before starting the program: an address in use is found at once.
	var listener, grpcListener net.Listener
	if addr != "none" {
		if path, ok := strings.CutPrefix(addr, "unix:"); ok {
			// a Unix socket, for a reverse proxy on the same machine
			os.Remove(path)
			if listener, err = net.Listen("unix", path); err != nil {
				die(err)
			}
			os.Chmod(path, 0660)
		} else if listener, err = net.Listen("tcp", addr); err != nil {
			die(err)
		}
	}
	if grpcAddr != "" {
		if grpcListener, err = net.Listen("tcp", grpcAddr); err != nil {
			die(err)
		}
	}
	config := map[string]any{
		"extra":     extra,
		"id":        fmt.Sprintf("%x", time.Now().UnixNano()),
		"program":   program,
		"templates": templates,
		"journal":   journal,
		"run":       append([]any{"node", filepath.Join(root, "host", "run.mjs")}, run...),
	}
	if journal != "" && !shards {
		// what a rollback needs is recorded beside the journal, for each
		// release of the program (host/run.mjs's --releases; not with
		// --shards yet)
		files := []any{}
		if descriptorSet != "" {
			files = append(files, descriptorSet)
		}
		config["releases"] = files
	}
	if _, _, err := sv.call("start", config); err != nil {
		die(err)
	}

	var mu sync.Mutex // the program takes one update at a time
	if g != nil {
		g.mu = &mu
		if _, err := g.call("setup", grpcPlan); err != nil {
			die(err)
		}
		mu.Lock()
		g.after() // (calls startup makes)
		mu.Unlock()
	}
	handler := func(w http.ResponseWriter, r *http.Request) {
		r.Body = http.MaxBytesReader(w, r.Body, 1<<20)
		if err := r.ParseForm(); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		form := map[string]any{}
		formAll := map[string]any{} // (every value of a field sent more than once: the admin's checkboxes)
		for k, v := range r.PostForm {
			form[k] = v[0]
			formAll[k] = v
		}
		at := now
		if at == "" {
			at = time.Now().UTC().Format(time.RFC3339)
		}
		query := map[string]any{}
		for k, v := range r.URL.Query() {
			query[k] = v[0]
		}
		host, scheme := r.Host, "http"
		if r.TLS != nil {
			scheme = "https"
		}
		if proxy {
			if h := r.Header.Get("X-Forwarded-Host"); h != "" {
				host = strings.TrimSpace(strings.Split(h, ",")[0])
			}
			if p := r.Header.Get("X-Forwarded-Proto"); p != "" {
				scheme = strings.ToLower(strings.TrimSpace(strings.Split(p, ",")[0]))
			}
		}
		jsonBody := ""
		if strings.HasPrefix(r.Header.Get("Content-Type"), "application/json") {
			data, err := io.ReadAll(r.Body)
			if err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			jsonBody = string(data)
		}
		cookies := map[string]any{}
		for _, c := range r.Cookies() {
			cookies[c.Name] = c.Value
		}
		req := map[string]any{
			"method":   r.Method,
			"path":     r.URL.Path,
			"query":    query,
			"referer":  r.Referer(),
			"host":     host,
			"scheme":   scheme,
			"form":     form,
			"form_all": formAll,
			"time":     at,
			"origin":   r.Header.Get("Origin"),
			"json":     jsonBody,
			"accept":   r.Header.Get("Accept"),
			"cookies":  cookies,
		}

		mu.Lock()
		res, body, err := sv.call("handle", req)
		if g != nil {
			g.after() // (a post may make calls, and answer requests)
		}
		mu.Unlock()
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		rd, _ := res.(map[string]any)
		status, err := strconv.Atoi(fmt.Sprint(rd["status"]))
		headers, ok := rd["headers"].(map[string]any)
		if err != nil || !ok {
			http.Error(w, "handle's result: want (status, headers, body)", http.StatusInternalServerError)
			return
		}
		for k, v := range headers {
			s, _ := v.(string)
			for _, line := range strings.Split(s, "\n") { // (several headers: a line each)
				w.Header().Add(k, line)
			}
		}
		w.Header().Set("Content-Length", strconv.Itoa(len(body)))
		w.WriteHeader(status)
		w.Write(body)
	}

	// time: a program with a source `time` and a variable `alarm` is sent
	// the time when an alarm is due (tick), checked every 10 ms
	go func() {
		for range time.Tick(10 * time.Millisecond) {
			mu.Lock()
			if _, _, err := sv.call("tick"); err != nil {
				fmt.Fprintln(os.Stderr, err)
			}
			if g != nil {
				g.after() // (an alarm's update may make calls, and answer requests)
			}
			mu.Unlock()
		}
	}()

	signals := make(chan os.Signal, 1)
	signal.Notify(signals, os.Interrupt, syscall.SIGTERM)
	go func() {
		<-signals
		mu.Lock() // not in the middle of an update
		prog.stop()
		sv.stop()
		os.Exit(0)
	}()
	if grpcListener != nil {
		gs := grpc.NewServer(grpc.UnknownServiceHandler(g.handle), grpc.ForceServerCodec(rawCodec{}))
		fmt.Fprintf(os.Stderr, "raisinserve: grpc://%s\n", grpcListener.Addr())
		if listener == nil {
			die(gs.Serve(grpcListener))
		}
		go func() { die(gs.Serve(grpcListener)) }()
	}
	if listener == nil {
		select {} // (--addr=none and no --grpc: just the calls)
	}
	fmt.Fprintf(os.Stderr, "raisinserve: http://%s/\n", listener.Addr())
	srv := &http.Server{
		Handler:           http.HandlerFunc(handler),
		ReadHeaderTimeout: 10 * time.Second, // (a client that never finishes its request holds nothing)
		ReadTimeout:       60 * time.Second,
		IdleTimeout:       120 * time.Second,
	}
	die(srv.Serve(listener))
}
