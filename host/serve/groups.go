// The program run once for each group of keys (--split=FIELD --groups=N;
// EXTENSIONS.md, "Groups"; design/groups.md).
//
// Each group is a server of its own, a raisinserve that this one starts, with
// a journal of its own. It gets the events whose FIELD hashes to it. This
// process finds the group of each request and passes it on. A page it makes
// itself (fronts): the relations that it lists are those of all groups, and a
// component is asked of the group of the key that it is given.
//
// A group is told which one it is (--group=K/N), so that the keys that it gives
// are no other's: K, K + N, K + 2N, ...
package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"hash/fnv"
	"io"
	"maps"
	"net"
	"net/http"
	"net/http/httputil"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/credentials/insecure"
	"google.golang.org/grpc/health"
	healthpb "google.golang.org/grpc/health/grpc_health_v1"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/reflect/protoreflect"
	"google.golang.org/protobuf/types/dynamicpb"
)

// maxGroups: more than one machine can run, and few enough to name in a list.
const maxGroups = 1000

// groups is the server in front of the groups.
type groups struct {
	field   string            // the field whose value says which group
	fields  map[string]string // ... in the messages of a method, by its name, where it is another
	all     []*group
	methods map[string]*method // by path
	health  *health.Server
	closing chan struct{} // closed: the server is stopping
	fronts  chan *front   // those that make no page now
	now     string        // --now
	proxy   bool          // --proxy
}

type group struct {
	number int // from 1
	cmd    *exec.Cmd
	alive  io.Closer // closed: it is to stop (its standard input)
	ended  chan struct{}
	conn   *grpc.ClientConn
	web    *httputil.ReverseProxy
	http   *http.Client // to its web address, whatever the URL's host
}

// front is a process that makes pages (serve/serve.ray's, which runs no
// program here).
type front struct {
	g     *groups
	sv    *serveRay
	next  *group            // the one that its next component is asked of
	has   map[*group]*state // what the page that it makes was given of each group
	moved bool              // the last call failed since a group was at another moment
}

// state is a part of what a group has, all of it at one moment.
type state struct {
	At      int64             `json:"at"`      // which moment: how many events it had taken
	Members map[string]string `json:"members"` // of relations, by name, as source
	Said    map[string]string `json:"said"`    // the program's lines for a component that was asked (`.ask of("x")`)
}

// groupsOf is what a journal's FILE.groups says: how its events were split.
type groupsOf struct {
	Split  string `json:"split"`
	Groups int    `json:"groups"`
}

// runGroups is main() for a server with --split. It doesn't return.
func runGroups(args []string) {
	addr, grpcAddr, split, journal, descriptorSet, secret := "localhost:8080", "", "", "", "", ""
	n, fronts, root := 0, 1, ""
	pass := []string{} // what each group is given
	g := &groups{fields: map[string]string{}, methods: map[string]*method{}, health: health.NewServer(), closing: make(chan struct{})}
	die := func(err error) {
		fmt.Fprintln(os.Stderr, "raisinserve:", err)
		os.Exit(2)
	}
	for ; len(args) > 0 && strings.HasPrefix(args[0], "--"); args = args[1:] {
		name, v, _ := strings.Cut(args[0], "=")
		switch name {
		case "--split":
			split = v
		case "--groups":
			var err error
			if n, err = strconv.Atoi(v); err != nil || n < 1 || n > maxGroups {
				die(fmt.Errorf("--groups=N: want a number, 1 to %d", maxGroups))
			}
		case "--addr":
			addr = v
		case "--grpc":
			grpcAddr = v
		case "--journal":
			journal = v
		case "--secret":
			secret = v
		case "--shards", "--copies", "--copy", "--rollback", "--upgrade", "--backup", "--restore", "--until":
			die(fmt.Errorf("%s can't be used with --split (yet)", name))
		default:
			if name == "--descriptor_set" {
				descriptorSet = v
			}
			switch name {
			case "--now":
				g.now = v
			case "--root":
				root = v
			case "--proxy":
				g.proxy = true
			case "--readers":
				if r, err := strconv.Atoi(v); err == nil && r > 1 {
					fronts = r
				}
			}
			pass = append(pass, args[0])
		}
	}
	if split == "" || n == 0 {
		die(errors.New("--split=FIELD and --groups=N need each other"))
	}
	if len(args) != 1 {
		die(errors.New("--split: want one program"))
	}
	if root == "" {
		root = defaultRoot()
	}
	split, check := strings.CutPrefix(split, "check:")
	if err := g.splitBy(split, descriptorSet); err != nil {
		die(err)
	}
	if check {
		if journal == "" {
			die(errors.New("--split=check:FIELD needs --journal=FILE, of a server without --split"))
		}
		os.Exit(checkSplit(root, args[0], split, n, journal, pass))
	}
	if journal != "" {
		if err := splitJournal(journal, groupsOf{split, n}); err != nil {
			die(err)
		}
	}
	dir, err := os.MkdirTemp("", "raisin") // (its sockets; short, as their paths must be)
	if err != nil {
		die(err)
	}
	if secret == "" && journal != "" {
		secret = journal + ".secret"
	} else if secret == "" {
		secret = filepath.Join(dir, "secret") // (this run's)
	}
	sig, err := newSigner(secret)
	if err != nil { // (made once, before the groups read it)
		die(err)
	}

	// Listen before starting the groups: an address in use is found at once.
	var listener, grpcListener net.Listener
	var failing sync.Once
	fail := func(err error) {
		first := false
		failing.Do(func() { first = true })
		if !first {
			select {} // (the process ends)
		}
		fmt.Fprintln(os.Stderr, "raisinserve:", err)
		g.stop(os.Kill)
		os.RemoveAll(dir)
		os.Exit(1)
	}
	if addr != "none" {
		if listener, err = listen(addr); err != nil {
			fail(err)
		}
	}
	if grpcAddr != "" {
		if grpcListener, err = listen(grpcAddr); err != nil {
			fail(err)
		}
	}
	var stopping atomic.Bool
	signals := make(chan os.Signal, 2)
	signal.Notify(signals, os.Interrupt, syscall.SIGTERM)
	exe, err := os.Executable()
	if err != nil {
		fail(err)
	}
	start := func(k int) error {
		argv := append([]string{fmt.Sprintf("--group=%d/%d", k, n), "--secret=" + secret, "--proxy"}, pass...)
		web, rpc := filepath.Join(dir, fmt.Sprintf("%d.web", k)), filepath.Join(dir, fmt.Sprintf("%d.grpc", k))
		if listener != nil {
			argv = append(argv, "--addr=unix:"+web)
		} else {
			argv = append(argv, "--addr=none")
		}
		if grpcListener != nil {
			argv = append(argv, "--grpc=unix:"+rpc)
		}
		if journal != "" {
			argv = append(argv, "--journal="+groupJournal(journal, k))
		}
		return g.start(k, exe, append(argv, args[0]), web, rpc, func() {
			if !stopping.Load() {
				fail(fmt.Errorf("group %d has ended", k))
			}
		})
	}
	started := make(chan error, 1)
	go func() {
		// the first alone, which may compile the program: the others find it done
		if err := start(1); err != nil || n == 1 {
			started <- err
			return
		}
		rest := make(chan error, n-1)
		for k := 2; k <= n; k++ {
			go func() { rest <- start(k) }()
		}
		var err error
		for k := 2; k <= n; k++ {
			if e := <-rest; e != nil {
				err = e
			}
		}
		started <- err
	}()
	select {
	case err := <-started:
		if err == nil && listener != nil {
			err = g.startFronts(root, fronts, sig)
		}
		if err != nil {
			fail(err)
		}
	case <-signals:
		stopping.Store(true)
		g.stop(os.Kill)
		os.RemoveAll(dir)
		os.Exit(1)
	}

	var gs *grpc.Server
	srv := &http.Server{
		Handler:           http.HandlerFunc(g.page),
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       60 * time.Second,
		IdleTimeout:       120 * time.Second,
	}
	if grpcListener != nil {
		gs = grpc.NewServer(grpc.UnknownServiceHandler(g.handle), grpc.ForceServerCodec(rawCodec{}))
		healthpb.RegisterHealthServer(gs, healthServer{g.health, g.closing})
	}
	ended := func(err error) {
		if stopping.Load() {
			select {} // (the process ends once the rest has: below)
		}
		fail(err)
	}
	if grpcListener != nil {
		fmt.Fprintf(os.Stderr, "raisinserve: grpc://%s\n", grpcListener.Addr())
		go func() { ended(gs.Serve(grpcListener)) }()
	}
	if listener != nil {
		fmt.Fprintf(os.Stderr, "raisinserve: http://%s/\n", listener.Addr())
		go func() { ended(srv.Serve(listener)) }()
	}
	// SIGTERM: no new requests, and those that were taken are answered, as
	// each group does; SIGINT, or a second SIGTERM: at once.
	s := <-signals
	stopping.Store(true)
	done := make(chan struct{})
	if s == syscall.SIGTERM {
		g.health.Shutdown()
		go func() {
			var both sync.WaitGroup
			both.Go(func() { g.stop(syscall.SIGTERM) })
			if gs != nil {
				both.Go(gs.GracefulStop)
			}
			both.Go(func() {
				ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
				defer cancel()
				srv.Shutdown(ctx)
			})
			both.Wait()
			close(done)
		}()
	} else {
		go func() { g.stop(os.Interrupt); close(done) }()
	}
	select {
	case <-done:
	case <-signals:
		g.stop(os.Interrupt)
	}
	os.RemoveAll(dir)
	os.Exit(0)
}

// listen listens at addr, HOST:PORT or unix:PATH.
func listen(addr string) (net.Listener, error) {
	path, ok := strings.CutPrefix(addr, "unix:")
	if !ok {
		return net.Listen("tcp", addr)
	}
	os.Remove(path)
	l, err := net.Listen("unix", path)
	if err == nil {
		os.Chmod(path, 0660)
	}
	return l, err
}

// checkSplit is main() for --split=check:FIELD: it returns the exit status.
func checkSplit(root, program, split string, n int, journal string, given []string) int {
	argv := []string{filepath.Join(root, "host", "splitcheck.mjs"), "--split=" + split, fmt.Sprintf("--groups=%d", n), "--journal=" + journal}
	forms := filepath.Dir(program)
	for _, a := range given {
		name, v, _ := strings.Cut(a, "=")
		switch name {
		case "--templates":
			forms = v
		case "--root", "--now", "--proxy", "--readers", "--grpc_target", "--grpc_timeout", "--release":
			// (not of the program's)
		default:
			argv = append(argv, a)
		}
	}
	cmd := exec.Command("node", append(argv, "--forms="+forms, program)...)
	cmd.Stdout, cmd.Stderr = os.Stdout, os.Stderr
	if err := cmd.Run(); err != nil {
		if exit := (*exec.ExitError)(nil); errors.As(err, &exit) {
			return max(exit.ExitCode(), 1)
		}
		fmt.Fprintln(os.Stderr, "raisinserve:", err)
		return 1
	}
	return 0
}

func groupJournal(journal string, k int) string { return fmt.Sprintf("%s.group%d", journal, k) }

// splitJournal makes sure that journal's events were split as they are to be.
func splitJournal(journal string, want groupsOf) error {
	path := journal + ".groups"
	data, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		if st, err := os.Stat(journal); err == nil && st.Size() > 0 {
			return fmt.Errorf("%s was made by a server without --split, and its events can't be split (yet)", journal)
		}
		data, err = json.Marshal(want)
		if err != nil {
			return err
		}
		return writeSynced(path, append(data, '\n'))
	} else if err != nil {
		return err
	}
	var was groupsOf
	if err := json.Unmarshal(data, &was); err != nil {
		return fmt.Errorf("%s: %v", path, err)
	}
	if was != want {
		return fmt.Errorf("the events of %s were split with --split=%s --groups=%d, which can't be changed (yet)", journal, was.Split, was.Groups)
	}
	return nil
}

// splitBy reads --split's value: FIELD, then METHOD.FIELD for each method in
// whose request it has another name.
func (g *groups) splitBy(split, descriptorSet string) error {
	names := map[string][]*method{}
	if descriptorSet != "" {
		files, err := readPool(descriptorSet)
		if err != nil {
			return err
		}
		for _, m := range methods(files) {
			g.methods[m.path] = m
			names[m.name] = append(names[m.name], m)
		}
	}
	for i, part := range strings.Split(split, ",") {
		name, field, of := strings.Cut(part, ".")
		if i == 0 && !of && name != "" {
			g.field = name
			continue
		}
		if i == 0 || !of || field == "" {
			return fmt.Errorf("--split=%s: want FIELD, or FIELD,METHOD.FIELD,...", split)
		}
		if names[name] == nil {
			return fmt.Errorf("--split: %s: the descriptor set has no method %s", part, name)
		}
		for _, m := range names[name] {
			if m.input.Fields().ByName(protoreflect.Name(field)) == nil {
				return fmt.Errorf("--split: %s: %s has no field %s", part, m.input.Name(), field)
			}
		}
		g.fields[name] = field
	}
	for _, m := range g.methods {
		if fd := g.keyField(m); fd != nil && (fd.IsList() || fd.IsMap() || fd.Message() != nil) {
			return fmt.Errorf("--split: %s.%s isn't one value", m.input.Name(), fd.Name())
		}
	}
	return nil
}

// keyField is the field of m's requests that says which group, or nil.
func (g *groups) keyField(m *method) protoreflect.FieldDescriptor {
	name := g.field
	if other, ok := g.fields[m.name]; ok {
		name = other
	}
	return m.input.Fields().ByName(protoreflect.Name(name))
}

// of is the group of key, the field's value as text.
func (g *groups) of(key string) *group {
	h := fnv.New32a()
	io.WriteString(h, key)
	return g.all[h.Sum32()%uint32(len(g.all))]
}

var groupsMu sync.Mutex // of groups.all, while they start

// start runs group k, and returns once it answers. gone is called when its
// process ends.
func (g *groups) start(k int, exe string, argv []string, web, rpc string, gone func()) error {
	gr := &group{number: k, cmd: exec.Command(exe, argv...), ended: make(chan struct{})}
	gr.cmd.Stdout = os.Stdout
	// (a Ctrl-C is for this process, which says when they are to stop)
	gr.cmd.SysProcAttr = ownGroup()
	stderr, err := gr.cmd.StderrPipe()
	if err != nil {
		return err
	}
	if gr.alive, err = gr.cmd.StdinPipe(); err != nil {
		return err
	}
	if err := gr.cmd.Start(); err != nil {
		return err
	}
	groupsMu.Lock()
	g.all = append(g.all, gr)
	for i := len(g.all) - 1; i > 0 && g.all[i-1].number > k; i-- { // (in order)
		g.all[i-1], g.all[i] = g.all[i], g.all[i-1]
	}
	groupsMu.Unlock()
	up := make(chan struct{})
	want := 0 // how many addresses it says that it listens at
	for _, a := range argv {
		if strings.HasPrefix(a, "--addr=unix:") || strings.HasPrefix(a, "--grpc=unix:") {
			want++
		}
	}
	go func() {
		lines := bufio.NewReader(stderr)
		for {
			line, err := lines.ReadString('\n')
			if strings.HasPrefix(line, "raisinserve: grpc://") || strings.HasPrefix(line, "raisinserve: http://") {
				if want--; want == 0 {
					close(up)
				}
			} else if line != "" {
				fmt.Fprintf(os.Stderr, "group %d: %s\n", k, strings.TrimRight(line, "\n"))
			}
			if err != nil {
				break
			}
		}
		gr.cmd.Wait()
		close(gr.ended)
		gone()
	}()
	gr.conn, err = grpc.NewClient("unix:"+rpc, grpc.WithTransportCredentials(insecure.NewCredentials()),
		grpc.WithDefaultCallOptions(grpc.ForceCodec(rawCodec{})))
	if err != nil {
		return err
	}
	transport := &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return new(net.Dialer).DialContext(ctx, "unix", web)
		},
		MaxIdleConnsPerHost: 64,
		DisableCompression:  true,
	}
	gr.web = &httputil.ReverseProxy{
		Rewrite: func(r *httputil.ProxyRequest) {
			r.Out.URL.Scheme, r.Out.URL.Host = "http", "group"
			r.Out.Host = r.In.Host
			r.Out.Header["X-Forwarded-For"] = r.In.Header["X-Forwarded-For"]
			r.SetXForwarded()
			for _, h := range []string{"X-Forwarded-Host", "X-Forwarded-Proto"} {
				if v := r.In.Header[h]; g.proxy && v != nil {
					r.Out.Header[h] = v // (what the proxy in front of this one says)
				}
			}
		},
		Transport: transport,
	}
	gr.http = &http.Client{Transport: transport}
	if want == 0 {
		return nil
	}
	select {
	case <-up:
		return nil
	case <-gr.ended:
		return fmt.Errorf("group %d didn't start", k)
	}
}

// stop sends every group s, and waits until they have ended.
func (g *groups) stop(s os.Signal) {
	select {
	case <-g.closing:
	default:
		close(g.closing)
	}
	groupsMu.Lock()
	all := append([]*group{}, g.all...)
	groupsMu.Unlock()
	for _, gr := range all {
		gr.cmd.Process.Signal(s)
	}
	for _, gr := range all {
		<-gr.ended
	}
}

// ---- gRPC

// handle passes a request on to its group; or to each, if it is for a stream
// and doesn't say which: then the answer is all of their messages.
func (g *groups) handle(_ any, stream grpc.ServerStream) error {
	path, _ := grpc.MethodFromServerStream(stream)
	m := g.methods[path]
	if m == nil {
		return status.Errorf(codes.Unimplemented, "%s: there is no such method", path)
	}
	var in []byte
	if err := stream.RecvMsg(&in); err != nil {
		return err
	}
	to := g.all
	if fd := g.keyField(m); fd != nil {
		req := dynamicpb.NewMessage(m.input)
		if err := proto.Unmarshal(in, req); err != nil {
			return status.Error(codes.InvalidArgument, err.Error())
		}
		to = []*group{g.of(req.Get(fd).String())}
	} else if !m.streaming {
		return status.Errorf(codes.Unimplemented, "%s: its request has no field %s, so this server, which is split by it, can't tell which group it is for", path, g.field)
	}
	ctx, cancel := context.WithCancel(stream.Context())
	defer cancel()
	if md, ok := metadata.FromIncomingContext(ctx); ok {
		md = md.Copy()
		for k := range md {
			if strings.HasPrefix(k, ":") || strings.HasPrefix(k, "grpc-") || k == "content-type" || k == "user-agent" || k == "te" {
				delete(md, k)
			}
		}
		ctx = metadata.NewOutgoingContext(ctx, md)
	}
	if !m.streaming {
		var out []byte
		if err := to[0].conn.Invoke(ctx, path, &in, &out); err != nil {
			return err
		}
		return stream.SendMsg(&out)
	}
	var mu sync.Mutex // one message at a time
	ends := make(chan error, len(to))
	taken := make(chan error, len(to))
	open := make(chan struct{})
	for _, gr := range to {
		go func() {
			from, err := gr.conn.NewStream(ctx, &grpc.StreamDesc{ServerStreams: true}, path)
			if err == nil {
				err = from.SendMsg(&in)
			}
			if err == nil {
				err = from.CloseSend()
			}
			if err == nil {
				_, err = from.Header()
			}
			taken <- err
			select {
			case <-open:
			case <-ctx.Done():
			}
			for err == nil {
				var out []byte
				if err = from.RecvMsg(&out); err == nil {
					mu.Lock()
					err = stream.SendMsg(&out)
					mu.Unlock()
				}
			}
			ends <- err
		}()
	}
	// (the client hears that it was taken once each group has it)
	failed := false
	for range to {
		failed = <-taken != nil || failed
	}
	if !failed {
		if err := stream.SendHeader(nil); err != nil {
			return err
		}
	}
	close(open)
	for range to {
		if err := <-ends; err != io.EOF {
			return err // (the others' streams end with ctx)
		}
	}
	return nil
}

// ---- pages

// inGroups: the paths at which a group answers this process, and no one else.
const inGroups = "/%group/"

// page answers a request for a page, or passes on a form to the group that it,
// or its address, names.
func (g *groups) page(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, maxBody)
	if strings.HasPrefix(r.URL.Path, inGroups) {
		http.NotFound(w, r)
		return
	}
	reads := r.Method == http.MethodGet || r.Method == http.MethodHead
	if reads && (readable(r) || strings.Contains(lastPart(r.URL.Path), ".")) { // (/admin/style.css)
		g.front(w, r)
		return
	}
	key := r.URL.Query()[g.field]
	if key == nil && !reads {
		// (read here, and again by the group)
		body, err := io.ReadAll(r.Body)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		r.Body = io.NopCloser(bytes.NewReader(body))
		if err := r.ParseForm(); err == nil {
			key = r.PostForm[g.field]
		}
		if fields := map[string]any{}; key == nil && strings.HasPrefix(r.Header.Get("Content-Type"), "application/json") && json.Unmarshal(body, &fields) == nil {
			if text, ok := fields[g.field].(string); ok {
				key = []string{text}
			}
		}
		r.Body = io.NopCloser(bytes.NewReader(body))
	}
	if key == nil {
		http.Error(w, fmt.Sprintf("This server is split by %s: say which, as in %s?%s=...", g.field, r.URL.Path, g.field), http.StatusBadRequest)
		return
	}
	g.of(key[0]).web.ServeHTTP(w, r)
}

// front makes a page of what all groups have.
func (g *groups) front(w http.ResponseWriter, r *http.Request) {
	req, err := pageRequest(r, g.now, g.proxy)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	f := <-g.fronts
	f.has = map[*group]*state{}
	res, body, err := f.sv.call("handle", req)
	// Each group is asked for what the page needs as it turns out to. If one
	// took an event in between, the page is made again, and gets all of that
	// at once.
	for tries := 0; err != nil && f.moved && tries < 10; tries++ {
		if err = f.again(); err == nil {
			res, body, err = f.sv.call("handle", req)
		}
	}
	g.fronts <- f
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	rd, _ := res.(map[string]any)
	writePage(w, rd, body)
}

// startFronts starts n processes that make pages.
func (g *groups) startFronts(root string, n int, sig *signer) error {
	text, err := g.all[0].asked("config", "")
	if err != nil {
		return err
	}
	conf := map[string]any{}
	if err := json.Unmarshal([]byte(text), &conf); err != nil {
		return err
	}
	// (as a group's, but that it runs nothing)
	for _, k := range []string{"keys", "releases", "resume", "feed"} {
		delete(conf, k)
	}
	conf["id"] = fmt.Sprintf("%x", time.Now().UnixNano())
	conf["journal"] = ""
	conf["split"] = g.field
	nowFn := func() float64 {
		if t, err := time.Parse(time.RFC3339, g.now); err == nil {
			return float64(t.UnixNano()) / 1e9
		}
		return float64(time.Now().UnixNano()) / 1e9
	}
	g.fronts = make(chan *front, n)
	came := make(chan error, n)
	for i := range n {
		go func() {
			f := &front{g: g}
			rest := answers(&child{}, nowFn, sig)
			sv, err := startServeRay(root, func(q, arg string) (*string, error) {
				if a, err, ok := f.answer(q, arg); ok {
					return a, err
				}
				return rest(q, arg)
			})
			if err == nil {
				f.sv = sv
				_, _, err = sv.call("start", conf)
			}
			if err == nil {
				g.fronts <- f
			} else {
				err = fmt.Errorf("pages, %d: %v", i+1, err)
			}
			came <- err
		}()
	}
	for range n {
		if e := <-came; e != nil {
			err = e
		}
	}
	return err
}

// answer answers what a page needs of the groups. false: it is something else.
func (f *front) answer(q, arg string) (*string, error, bool) {
	switch q {
	case "members_of":
		if err := f.need(f.g.all, []string{arg}, nil); err != nil {
			return nil, err, true
		}
		texts := []string{}
		for _, gr := range f.g.all {
			texts = append(texts, f.has[gr].Members[arg])
		}
		text := strings.Join(texts, "\n")
		return &text, nil, true
	case "ask_group":
		f.next = f.g.of(arg)
		none := ""
		return &none, nil, true
	case "converse": // (a component: ".ask ...", and an echo of until)
		until, lines, _ := strings.Cut(arg, "\n")
		ask, _, _ := strings.Cut(lines, "\n")
		if f.next == nil || !asks(ask) {
			return nil, errors.New("only a component can be asked, of a group"), true
		}
		if err := f.need([]*group{f.next}, nil, []string{ask}); err != nil {
			return nil, err, true
		}
		text := f.has[f.next].Said[ask] + until
		f.next = nil
		return &text, nil, true
	}
	return nil, nil, false
}

// need makes sure that has has these relations and answers of these groups.
func (f *front) need(of []*group, names, asked []string) error {
	got := make([]*state, len(of))
	errs := make([]error, len(of))
	var all sync.WaitGroup
	for i, gr := range of {
		has := f.has[gr]
		if has != nil && holds(has.Members, names) && holds(has.Said, asked) {
			continue
		}
		all.Go(func() { got[i], errs[i] = gr.state(names, asked) })
	}
	all.Wait()
	if err := errors.Join(errs...); err != nil {
		return err
	}
	f.moved = false
	for i, gr := range of {
		has := f.has[gr]
		if got[i] == nil {
			continue
		}
		if has == nil {
			f.has[gr] = got[i]
			continue
		}
		f.moved = f.moved || has.At != got[i].At
		maps.Copy(has.Members, got[i].Members)
		maps.Copy(has.Said, got[i].Said)
	}
	if f.moved {
		return errMoved
	}
	return nil
}

func holds(m map[string]string, keys []string) bool {
	for _, k := range keys {
		if _, ok := m[k]; !ok {
			return false
		}
	}
	return true
}

// again asks each group anew for all that it was asked for the page.
func (f *front) again() error {
	f.moved, f.next = false, nil
	errs := make([]error, len(f.g.all))
	news := make([]*state, len(f.g.all))
	var all sync.WaitGroup
	for i, gr := range f.g.all {
		if has := f.has[gr]; has != nil {
			all.Go(func() {
				news[i], errs[i] = gr.state(slices.Collect(maps.Keys(has.Members)), slices.Collect(maps.Keys(has.Said)))
			})
		}
	}
	all.Wait()
	for i, gr := range f.g.all {
		if news[i] != nil {
			f.has[gr] = news[i]
		}
	}
	return errors.Join(errs...)
}

// state asks the group for the relations names, and the components asked.
func (gr *group) state(names, asked []string) (*state, error) {
	want, err := json.Marshal([][]string{names, asked})
	if err != nil {
		return nil, err
	}
	text, err := gr.asked("state", string(want))
	if err != nil {
		return nil, err
	}
	s := &state{}
	return s, json.Unmarshal([]byte(text), s)
}

// asked asks the group something that inGroup answers.
func (gr *group) asked(what, arg string) (string, error) {
	res, err := gr.http.Post("http://group"+strings.Replace(inGroups, "%", "%25", 1)+what, "text/plain", strings.NewReader(arg))
	if err != nil {
		return "", err
	}
	defer res.Body.Close()
	text, err := io.ReadAll(res.Body)
	if err == nil && res.StatusCode != http.StatusOK {
		err = fmt.Errorf("group %d: %s", gr.number, strings.TrimSpace(string(text)))
	}
	return string(text), err
}

// inGroup is handler, for a server that is a group: it also answers the one in
// front of it. config is what it was started with (serve.ray's start()).
func inGroup(handler http.HandlerFunc, mu *programLock, sv *serveRay, prog *child, config map[string]any) http.HandlerFunc {
	answer := func(what, arg string) ([]byte, error) {
		switch what {
		case "config":
			return json.Marshal(config)
		case "state":
			var want [2][]string
			if err := json.Unmarshal([]byte(arg), &want); err != nil {
				return nil, err
			}
			s, err := stateOf(want[0], want[1], mu, sv, prog)
			if err != nil {
				return nil, err
			}
			return json.Marshal(s)
		}
		return nil, errors.New("there is no " + what)
	}
	return func(w http.ResponseWriter, r *http.Request) {
		what, ok := strings.CutPrefix(r.URL.Path, inGroups)
		if !ok {
			handler(w, r)
			return
		}
		arg, err := io.ReadAll(r.Body)
		var body []byte
		if err == nil {
			body, err = answer(what, string(arg))
		}
		if err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		w.Write(body)
	}
}

// stateOf is what this server, a group, has of the relations names, and its
// answers to the components asked.
func stateOf(names, asked []string, mu *programLock, sv *serveRay, prog *child) (*state, error) {
	s := &state{Members: map[string]string{}, Said: map[string]string{}}
	members := func(body []byte) {
		if len(names) > 0 {
			for i, text := range strings.Split(string(body), "\n") { // (each on a line of its own)
				s.Members[names[i]] = text
			}
		}
	}
	if len(asked) == 0 {
		if _, body, at, done := prog.readers.callAt("members", names); done {
			members(body)
			s.At = at
			return s, nil
		}
	}
	mu.Lock()
	defer mu.Unlock()
	if len(names) > 0 {
		_, body, err := sv.call("members", names)
		if err != nil {
			return nil, err
		}
		members(body)
	}
	for _, ask := range asked {
		if !asks(ask) || strings.Contains(ask, "\n") {
			return nil, errors.New("only a component can be asked")
		}
		prog.asks++
		until := fmt.Sprintf("%%serve sync group.%d", prog.asks)
		said, err := prog.asked(until, ask+"\n.echo "+until)
		if err != nil {
			return nil, err
		}
		s.Said[ask] = strings.TrimSuffix(said, until)
	}
	s.At = prog.given
	if rs := prog.readers; rs != nil {
		rs.mu.Lock()
		s.At = rs.at // (as a reader counts)
		rs.mu.Unlock()
	}
	return s, nil
}
