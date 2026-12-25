// The groups of a split server (groups.go) on several servers (--split with
// --copies; EXTENSIONS.md, "Groups on several servers"; design/groups.md).
//
// Each group has three copies (copies.go), on three of the servers: group k is
// on the k-th and the two after it, counted around the list, and the first of
// them leads it when it can. The third only keeps the journal (keeper.go). A
// server starts the copies that it has, and passes a request for a group whose
// program it doesn't run on to a server that does, over the servers' own
// connections (copynet.go).
package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httputil"
	"os"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"google.golang.org/grpc"
	"google.golang.org/grpc/backoff"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/connectivity"
	"google.golang.org/grpc/credentials/insecure"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/status"
)

const (
	copiesOfGroup = 3
	// programsOfGroup is how many of them, the first ones, run the program
	programsOfGroup = 2
	// theGroup says, in what one server passes on to another, which group it is for
	theGroup = "raisin-group"
	// askEvery is how often a server asks each other one if it is there
	askEvery = 300 * time.Millisecond
)

// servers is what a server knows of the others.
type servers struct {
	names []string // as --copies gives them
	name  string   // this one's
	net   *copyNet
	what  string // the hash of what must be the same for all

	mu    sync.Mutex
	leads map[int]bool // the groups whose leader is here
	other map[string]*server
}

type server struct {
	seen  time.Time // when it answered last
	leads []int
	conns map[net.Conn]bool // those to it
}

// newServers reads --copies' list, --copy, and the options that are for the
// connections.
func newServers(list, name, cert, key, ca string, n int) (*servers, error) {
	s := &servers{names: strings.Split(list, ","), name: name, leads: map[int]bool{}, other: map[string]*server{}}
	if len(s.names) < copiesOfGroup {
		return nil, fmt.Errorf("--copies: want %d servers or more, HOST:PORT,...", copiesOfGroup)
	}
	if n < len(s.names) {
		return nil, fmt.Errorf("--groups=%d: want at least one for each of the %d servers", n, len(s.names))
	}
	used := map[string]string{}
	for _, a := range s.names {
		if _, err := portAfter(a, n); err != nil {
			return nil, fmt.Errorf("--copies: %v", err)
		}
		// (a group's copy listens at the server's port and the group's number)
		for k := 0; k <= n; k++ {
			at, _ := portAfter(a, k)
			if used[at] != "" {
				return nil, fmt.Errorf("--copies: %s and %s: each server uses its port and the %d after it", used[at], a, n)
			}
			used[at] = a
		}
		s.other[a] = &server{conns: map[net.Conn]bool{}}
	}
	if s.other[name] == nil {
		return nil, fmt.Errorf("--copy: want this server's address, one of --copies': %s", list)
	}
	delete(s.other, name)
	var err error
	s.net, err = newCopyNet(s.names, name, cert, key, ca, func(string) hello {
		s.mu.Lock()
		defer s.mu.Unlock()
		h := hello{Base: s.what}
		for k := range s.leads {
			h.Leads = append(h.Leads, k)
		}
		return h
	}, nil)
	return s, err
}

// portAfter is addr with a port k higher.
func portAfter(addr string, k int) (string, error) {
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return "", err
	}
	p, err := strconv.Atoi(port)
	if err != nil || p < 1 || p+k > 65535 {
		return "", fmt.Errorf("%s: want a port with %d after it", addr, k)
	}
	return net.JoinHostPort(host, strconv.Itoa(p+k)), nil
}

// of is the servers that have group k, the one that is to lead first.
func (s *servers) of(k int) []string {
	at := []string{}
	for i := range copiesOfGroup {
		at = append(at, s.names[(k-1+i)%len(s.names)])
	}
	return at
}

// has says whether this server runs the program of group k.
func (s *servers) has(k int) bool { return slices.Contains(s.of(k)[:programsOfGroup], s.name) }

// keeps says whether this server has the copy of group k that only keeps its
// journal.
func (s *servers) keeps(k int) bool { return slices.Contains(s.of(k)[programsOfGroup:], s.name) }

// copyOptions are those that make a server a copy of group k (copies.go).
func (s *servers) copyOptions(k int) []string {
	at := []string{}
	for _, a := range s.of(k) {
		p, _ := portAfter(a, k)
		at = append(at, p)
	}
	own, _ := portAfter(s.name, k)
	return []string{"--copies=" + strings.Join(at, ","), "--copy=" + own, "--copies_first", "--copies_keeps=" + at[programsOfGroup]}
}

// heard takes in a line of the log of group k's copy, which says who leads
// (copies.go's watch).
func (s *servers) heard(k int, line string) {
	own, _ := portAfter(s.name, k)
	switch strings.TrimSpace(line) {
	case "raisinserve: copies: " + own + " leads":
		s.mu.Lock()
		s.leads[k] = true
		s.mu.Unlock()
	case "raisinserve: copies: " + own + " doesn't lead any more":
		s.mu.Lock()
		delete(s.leads, k)
		s.mu.Unlock()
	}
}

// same sets what must be the same for all the servers.
func (s *servers) same(split groupsOf, key []byte) {
	text, _ := json.Marshal(split)
	h := sha256.New()
	h.Write(text)
	h.Write([]byte{0})
	h.Write(key) // (one server signs what another reads)
	s.mu.Lock()
	s.what = hex.EncodeToString(h.Sum(nil))
	s.mu.Unlock()
}

// watch asks each other server, now and again, if it is there. When one isn't,
// what waits for its answers is told so.
func (s *servers) watch(silence time.Duration, die func(error)) {
	for name, o := range s.other {
		go func() {
			for ; ; time.Sleep(askEvery) {
				h, err := s.net.askHello(name, "")
				if err == nil && h.Base != s.what && h.Base != "" {
					die(fmt.Errorf("%s was given another --split, --groups or --copies, or another --secret file: they must be the same for each server", name))
				}
				s.mu.Lock()
				if err == nil {
					o.seen, o.leads = time.Now(), h.Leads
				} else if time.Since(o.seen) > silence+askEvery {
					o.leads = nil
					for c := range o.conns {
						c.Close()
						delete(o.conns, c)
					}
				}
				s.mu.Unlock()
			}
		}()
	}
}

// dial connects to a server that runs group k: the one whose copy leads, if
// it is known. It asks each once.
func (s *servers) dial(ctx context.Context, k int, kind byte) (net.Conn, error) {
	at := s.of(k)[:programsOfGroup]
	s.mu.Lock()
	rank := func(name string) int {
		switch o := s.other[name]; {
		case slices.Contains(o.leads, k):
			return 0
		case time.Since(o.seen) < 2*time.Second:
			return 1
		}
		return 2
	}
	slices.SortStableFunc(at, func(a, b string) int { return rank(a) - rank(b) })
	s.mu.Unlock()
	var last error
	for _, name := range at {
		if ctx.Err() != nil {
			break
		}
		conn, err := s.net.dial(name, kind, time.Second)
		if err != nil {
			last = err
			continue
		}
		o := s.other[name]
		c := &known{Conn: conn}
		c.closed = func() {
			s.mu.Lock()
			delete(o.conns, c)
			s.mu.Unlock()
		}
		s.mu.Lock()
		o.conns[c] = true
		s.mu.Unlock()
		return c, nil
	}
	return nil, errors.Join(ctx.Err(), last)
}

// known is a connection to another server, in its conns until it is closed.
type known struct {
	net.Conn
	once   sync.Once
	closed func()
}

func (c *known) Close() error {
	c.once.Do(func() { go c.closed() }) // (watch, which holds the lock, may close it)
	return c.Conn.Close()
}

// elsewhere is a group whose program this server doesn't run.
func (s *servers) elsewhere(k int) (*group, error) {
	gr := &group{number: k, elsewhere: true}
	var err error
	gr.conn, err = grpc.NewClient(fmt.Sprintf("passthrough:///group %d", k), grpc.WithTransportCredentials(insecure.NewCredentials()), // (copynet.go encrypts)
		grpc.WithDefaultCallOptions(grpc.ForceCodec(rawCodec{})),
		grpc.WithContextDialer(func(ctx context.Context, _ string) (net.Conn, error) { return s.dial(ctx, k, forGRPC) }),
		grpc.WithConnectParams(grpc.ConnectParams{Backoff: backoff.Config{BaseDelay: 50 * time.Millisecond, Multiplier: 1.5, Jitter: 0.2, MaxDelay: 300 * time.Millisecond}, MinConnectTimeout: 4 * time.Second}))
	if err != nil {
		return nil, err
	}
	gr.reach(func(ctx context.Context) (net.Conn, error) {
		for limit := time.Now().Add(holding); ; {
			conn, err := s.dial(ctx, k, forWeb)
			if err == nil || ctx.Err() != nil || time.Now().After(limit) {
				return conn, err
			}
			time.Sleep(50 * time.Millisecond)
		}
	}, true)
	return gr, nil
}

// ready waits a little for a connection to a group elsewhere, so that a
// request isn't refused that hasn't been sent.
func (gr *group) ready(ctx context.Context) error {
	if !gr.elsewhere {
		return nil
	}
	ctx, cancel := context.WithTimeout(ctx, holding)
	defer cancel()
	for {
		at := gr.conn.GetState()
		if at == connectivity.Ready {
			return nil
		}
		gr.conn.Connect()
		if !gr.conn.WaitForStateChange(ctx, at) {
			return status.Errorf(codes.Unavailable, "no server that has group %d can be reached", gr.number)
		}
	}
}

// serve answers what the other servers pass on. The groups are g's.
func (s *servers) serve(g *groups, withGRPC bool) (leave func()) {
	here := func(text string) *group {
		k, _ := strconv.Atoi(text)
		if k < 1 || k > len(g.all) || g.all[k-1].elsewhere {
			return nil
		}
		return g.all[k-1]
	}
	web := &http.Server{ReadHeaderTimeout: 10 * time.Second, Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gr := here(r.Header.Get(theGroup))
		if gr == nil {
			unavailable(w, errors.New("this server hasn't that group"))
			return
		}
		r.Header.Del(theGroup)
		gr.asIs.ServeHTTP(w, r)
	})}
	go web.Serve(s.net.listener(forWeb))
	leaves := func() {
		s.net.raftLayer().Close() // (they connect to another)
		go web.Shutdown(context.Background())
	}
	if !withGRPC {
		return leaves
	}
	rpcs := grpc.NewServer(grpc.UnknownServiceHandler(func(_ any, stream grpc.ServerStream) error {
		path, _ := grpc.MethodFromServerStream(stream)
		md, _ := metadata.FromIncomingContext(stream.Context())
		m := g.methods[path]
		var gr *group
		if of := md.Get(theGroup); len(of) == 1 {
			gr = here(of[0])
		}
		if m == nil || gr == nil {
			return status.Errorf(codes.Unavailable, "%s: this server hasn't that group, or that method", path)
		}
		var in []byte
		if err := stream.RecvMsg(&in); err != nil {
			return err
		}
		return g.pass(stream, m, in, []*group{gr})
	}), grpc.ForceServerCodec(rawCodec{}))
	go rpcs.Serve(s.net.listener(forGRPC))
	return func() {
		leaves()
		go rpcs.GracefulStop()
	}
}

// reach sets how the group's web address is reached: dial connects to it.
func (gr *group) reach(dial func(ctx context.Context) (net.Conn, error), elsewhere bool) {
	transport := &http.Transport{
		DialContext:         func(ctx context.Context, _, _ string) (net.Conn, error) { return dial(ctx) },
		MaxIdleConnsPerHost: 64,
		IdleConnTimeout:     30 * time.Second,
		DisableCompression:  true,
	}
	gr.http = &http.Client{Transport: transport}
	proxy := func(rewrite func(*httputil.ProxyRequest)) *httputil.ReverseProxy {
		return &httputil.ReverseProxy{
			Transport: transport,
			Rewrite: func(r *httputil.ProxyRequest) {
				r.Out.URL.Scheme, r.Out.URL.Host = "http", "group"
				r.Out.Host = r.In.Host
				for _, h := range []string{"X-Forwarded-For", "X-Forwarded-Host", "X-Forwarded-Proto"} {
					if v := r.In.Header[h]; v != nil {
						r.Out.Header[h] = v
					}
				}
				rewrite(r)
				if elsewhere {
					r.Out.Header.Set(theGroup, strconv.Itoa(gr.number))
				}
			},
			ErrorHandler: func(w http.ResponseWriter, r *http.Request, err error) {
				if r.Context().Err() == nil {
					fmt.Fprintf(os.Stderr, "raisinserve: group %d: %v\n", gr.number, err)
				}
				unavailable(w, fmt.Errorf("group %d can't be reached", gr.number))
			},
		}
	}
	gr.asIs = proxy(func(*httputil.ProxyRequest) {})
	gr.web = proxy(func(r *httputil.ProxyRequest) {
		said := r.Out.Header.Clone()
		r.SetXForwarded()
		if gr.proxied { // (what the proxy in front of this server says)
			for _, h := range []string{"X-Forwarded-Host", "X-Forwarded-Proto"} {
				if v := said[h]; v != nil {
					r.Out.Header[h] = v
				}
			}
		}
	})
}
