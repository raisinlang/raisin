// The program run once for each group of keys (--split=FIELD --groups=N;
// EXTENSIONS.md, "Groups"; design/groups.md).
//
// Each group is a server of its own, a raisinserve that this one starts, with
// a journal of its own. It gets the events whose FIELD hashes to it. This
// process only finds the group of each request and passes it on.
//
// A group is told which one it is (--group=K/N), so that the keys that it gives
// are no other's: K, K + N, K + 2N, ...
package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"hash/fnv"
	"io"
	"net"
	"net/http"
	"net/http/httputil"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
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
}

type group struct {
	number int // from 1
	cmd    *exec.Cmd
	alive  io.Closer // closed: it is to stop (its standard input)
	ended  chan struct{}
	conn   *grpc.ClientConn
	web    *httputil.ReverseProxy
}

// groupsOf is what a journal's FILE.groups says: how its events were split.
type groupsOf struct {
	Split  string `json:"split"`
	Groups int    `json:"groups"`
}

// runGroups is main() for a server with --split. It doesn't return.
func runGroups(args []string) {
	addr, grpcAddr, split, journal, descriptorSet, secret := "localhost:8080", "", "", "", "", ""
	n := 0
	pass := []string{} // what each group is given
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
			pass = append(pass, args[0])
		}
	}
	if split == "" || n == 0 {
		die(errors.New("--split=FIELD and --groups=N need each other"))
	}
	if len(args) != 1 {
		die(errors.New("--split: want one program"))
	}
	g := &groups{fields: map[string]string{}, methods: map[string]*method{}, health: health.NewServer(), closing: make(chan struct{})}
	if err := g.splitBy(split, descriptorSet); err != nil {
		die(err)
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
	if _, err := newSigner(secret); err != nil { // (made once, before the groups read it)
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
	gr.web = &httputil.ReverseProxy{
		Rewrite: func(r *httputil.ProxyRequest) {
			r.Out.URL.Scheme, r.Out.URL.Host = "http", "group"
			r.Out.Host = r.In.Host
			r.Out.Header["X-Forwarded-For"] = r.In.Header["X-Forwarded-For"]
			r.SetXForwarded()
		},
		Transport: &http.Transport{
			DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
				return new(net.Dialer).DialContext(ctx, "unix", web)
			},
			MaxIdleConnsPerHost: 64,
			DisableCompression:  true,
		},
	}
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

// page passes a request for a page, or a form, on to the group that its
// query, or the form, names.
func (g *groups) page(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, maxBody)
	key := r.URL.Query()[g.field]
	if key == nil && r.Method == http.MethodPost {
		// (read here, and again by the group)
		body, err := io.ReadAll(r.Body)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		r.Body = io.NopCloser(strings.NewReader(string(body)))
		if err := r.ParseForm(); err == nil {
			key = r.PostForm[g.field]
		}
		r.Body = io.NopCloser(strings.NewReader(string(body)))
	}
	if key == nil && r.Method != http.MethodPost && strings.Contains(lastPart(r.URL.Path), ".") {
		g.all[0].web.ServeHTTP(w, r) // (a file, which each has)
		return
	}
	if key == nil {
		http.Error(w, fmt.Sprintf("This server is split by %s: say which, as in %s?%s=...", g.field, r.URL.Path, g.field), http.StatusBadRequest)
		return
	}
	g.of(key[0]).web.ServeHTTP(w, r)
}
