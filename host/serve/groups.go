// The program run once for each group of keys (--split=FIELD --groups=N;
// EXTENSIONS.md, "Groups"; design/load.md).
//
// Each group is a server of its own, a raisinserve that this one starts, with
// a journal of its own. It gets the events whose FIELD hashes to it. This
// process finds the group of each request and passes it on. A page it makes
// itself (fronts): the relations that it lists are those of all groups, and a
// component is asked of the group of the key that it is given.
//
// A group is told which one it is (--group=K/N), so that the keys that it gives
// are no other's: K, K + N, K + 2N, ...
//
// With --affinity=FIELD2 as well (#259), a gRPC request that has no FIELD
// but has FIELD2 goes to every group: --split=order_id --affinity=symbol has each
// group take some of the orders, and all of them the prices, which only name
// the symbol. It is answered once every group has taken it, with the first
// group's answer. (The value is kept as part of --split's:
// order_id,affinity=symbol.) So is a form that names only FIELD2.
//
// With --spread=S too, only S groups have the data of one value of FIELD2: an
// event with both keys goes to one of its value's S groups, chosen by FIELD,
// and one with only FIELD2 to those S. --spread=1,ACME=4 gives the busy ACME
// 4 groups, and each other symbol 1. (Kept as ,spread=1,spread=ACME=4.)
package main

import (
	"bufio"
	"bytes"
	"cmp"
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"hash/fnv"
	"io"
	"maps"
	"net"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"google.golang.org/grpc"
	"google.golang.org/grpc/backoff"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/connectivity"
	"google.golang.org/grpc/credentials/insecure"
	"google.golang.org/grpc/health"
	healthpb "google.golang.org/grpc/health/grpc_health_v1"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/reflect/protoreflect"
	"google.golang.org/protobuf/types/dynamicpb"
)

// defaultGroups is how many groups a cluster has at least, if --groups isn't given:
// up to that many servers can each lead one, and two or three servers get about
// as much to do.
const defaultGroups = 8

// memoryOfGroup is about what a group's processes take under load: the
// exchange's (examples/exchange), in MB.
const memoryOfGroup = 700

// bestGroups is how many groups take the most events together on this machine.
// One takes its events one after another, so it keeps about one core
// busy: with fewer groups some cores have nothing to do, and with more they
// only take turns (measured with the exchange, on 1 to 3 cores). Go's own count of
// the cores heeds what a container is allowed.
func bestGroups() int {
	n := runtime.GOMAXPROCS(0)
	if free := freeMemory(); free > 0 {
		n = min(n, free/memoryOfGroup)
	}
	return max(1, min(n, maxGroups))
}

// freeMemory is how much memory there is for groups, in MB, or 0: unknown.
func freeMemory() int {
	free := 0
	if data, err := os.ReadFile("/proc/meminfo"); err == nil {
		for _, line := range strings.Split(string(data), "\n") {
			if f := strings.Fields(line); len(f) > 1 && f[0] == "MemAvailable:" {
				kb, _ := strconv.Atoi(f[1])
				free = kb / 1024
			}
		}
	}
	number := func(path string) int {
		data, _ := os.ReadFile(path)
		n, _ := strconv.Atoi(strings.TrimSpace(string(data))) // ("max": 0)
		return n >> 20
	}
	const cg = "/sys/fs/cgroup/memory."
	if most := number(cg + "max"); most > 0 {
		if left := max(1, most-number(cg+"current")); free == 0 || left < free {
			free = left
		}
	}
	return free
}

// memorySpace is how many bytes of memory are free, as freeMemory has it, and
// how many there are (the container's limit, if that is less); -1: unknown.
func memorySpace() (free, total int64) {
	free, total = -1, -1
	if mb := freeMemory(); mb > 0 {
		free = int64(mb) << 20
	}
	if data, err := os.ReadFile("/proc/meminfo"); err == nil {
		for _, line := range strings.Split(string(data), "\n") {
			if f := strings.Fields(line); len(f) > 1 && f[0] == "MemTotal:" {
				kb, _ := strconv.ParseInt(f[1], 10, 64)
				total = kb << 10
			}
		}
	}
	if data, err := os.ReadFile("/sys/fs/cgroup/memory.max"); err == nil {
		if most, err := strconv.ParseInt(strings.TrimSpace(string(data)), 10, 64); err == nil && most > 0 && (total < 0 || most < total) {
			total = most
		}
	}
	return free, total
}

// maxGroups: more than one machine can run, and few enough to name in a list.
const maxGroups = 1000

// leaving is how long a server that stops still passes on what comes.
const leaving = 200 * time.Millisecond

// groups is the server in front of the groups.
type groups struct {
	field   string // the field whose value says which group
	split   string // --split's value; "": one group has all events (one)
	routes  atomic.Pointer[routes]
	all     []*group
	health  *health.Server
	closing chan struct{} // closed: the server is stopping
	fronts  chan *front   // those that make no page now
	now     string        // --now
	proxy   bool          // --proxy
	busy    atomic.Int64  // how many requests with one answer are being passed on
	cluster *cluster      // nil: this server has every group, and no others
	root    string        // --root
	dir     string        // where the groups' sockets are
	journal string        // --journal
	first   chan struct{} // closed once a group runs, which may have had to compile the program
	up      sync.Once     // (closes it)
	begun   atomic.Bool   // a group is being started
	shown   shown         // which release the pages are of (groupupgrade.go)
	asked   sync.Mutex    // held while the groups are upgraded
	room    *room         // the disk and memory here (room.go), or nil
}

// routes says which group a gRPC request is for. Another release may have
// others.
type routes struct {
	field    string
	affinity string             // --affinity's field, or ""
	spread   int                // --spread: how many groups have the data of one of its values; 0: all
	spreads  map[string]int     // ... of these values, instead
	fields   map[string]string  // the field in the messages of a method, by its name, where it is another
	methods  map[string]*method // by path
}

type group struct {
	g       *groups
	number  int                    // from 1
	web     *httputil.ReverseProxy // for a request from outside, to the copy that leads
	pages   *httputil.ReverseProxy // ... that only asks for a page, rather to the one here
	http    *http.Client           // to its web address, whatever the URL's host
	proxied bool                   // --proxy

	mu    sync.Mutex
	here  *process                    // its copy here, or nil
	conns map[string]*grpc.ClientConn // to its copies, by server ("": the one here)
	runs  string                      // the id of the release that its copy here runs, or keeps
}

func (gr *group) String() string {
	if gr.g.one() {
		return "the program"
	}
	return fmt.Sprintf("group %d", gr.number)
}

// process is a group's server, or a copy of it that only keeps the journal.
type process struct {
	cmd   *exec.Cmd
	alive io.WriteCloser // closed: it is to stop (its standard input)
	ended chan struct{}
	stops atomic.Bool // it was told to
	is    copyAt      // of a cluster
}

// front is a process that makes pages (serve/serve.ray's, which runs no
// program here).
type front struct {
	g     *groups
	sv    *serveRay
	next  *group            // the one that its next component is asked of
	has   map[*group]*state // what the page that it makes was given of each group
	gone  error             // a group that it needs can't be reached
	moved bool              // the last call failed since a group was at another moment
}

// state is a part of what a group has, all of it at one moment.
type state struct {
	At      string            `json:"at"`      // which moment: which process says so, and how many events it had taken
	Members map[string]string `json:"members"` // of relations, by name, as source
	Release string            `json:"release"` // which one it runs: madeOf's
	Said    map[string]string `json:"said"`    // the program's lines for a component that was asked (`.ask of("x")`)
}

// groupsOf is what a journal's FILE.groups says: how its events were split.
type groupsOf struct {
	Split  string `json:"split"`
	Groups int    `json:"groups"`
}

// runGroups is main() for a server with --split. It doesn't return.
func runGroups(args []string) {
	addr, grpcAddr, split, journal, descriptorSet, secret, clusterPath := "localhost:8080", "", "", "", "", "", ""
	seeds, alone, address, remove, list, silence := []string{}, false, "", "", false, 300*time.Millisecond
	n, fronts, root, affinity, spread := 0, 1, "", "", ""
	pass := []string{} // what each group is given
	g := &groups{shown: shown{changed: make(chan struct{}, 1)}, health: health.NewServer(), closing: make(chan struct{}), first: make(chan struct{})}
	die := func(err error) {
		fmt.Fprintln(os.Stderr, "raisinserve:", err)
		os.Exit(2)
	}
	for ; len(args) > 0 && strings.HasPrefix(args[0], "--"); args = args[1:] {
		name, v, _ := strings.Cut(args[0], "=")
		switch name {
		case "--split":
			split = v
		case "--affinity":
			affinity = v
		case "--spread":
			spread = v
		case "--groups":
			var err error
			if v == "auto" {
				n = 0
			} else if n, err = strconv.Atoi(v); err != nil || n < 1 || n > maxGroups {
				die(fmt.Errorf("--groups=N: want a number, 1 to %d, or auto", maxGroups))
			}
		case "--addr":
			addr = v
		case "--grpc":
			grpcAddr = v
		case "--journal":
			journal = v
		case "--secret":
			secret = v
		case "--join":
			if alone = v == "none"; alone {
				seeds = nil
				break
			}
			var err error
			if seeds, err = addressList(v); err != nil {
				die(fmt.Errorf("--join: %v", err))
			}
		case "--cluster":
			clusterPath = v
		case "--address":
			if _, _, err := net.SplitHostPort(v); err != nil {
				die(fmt.Errorf("--address: want HOST:PORT: %v", err))
			}
			address = v
		case "--servers":
			list = true
		case "--remove":
			remove = v
		case "--rollback", "--upgrade", "--backup", "--restore", "--until":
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
			case "--copies_timeout":
				if d, err := time.ParseDuration(v); err == nil && d > 0 {
					silence = d
				}
			case "--readers":
				if r, err := strconv.Atoi(v); err == nil && r > 1 {
					fronts = r
				}
			}
			pass = append(pass, args[0])
		}
	}
	split, check := strings.CutPrefix(split, "check:")
	if affinity != "" {
		if split == "" {
			die(errors.New("--affinity=FIELD needs --split=FIELD"))
		}
		split += ",affinity=" + affinity
	}
	if spread != "" {
		if affinity == "" {
			die(errors.New("--spread=N needs --affinity=FIELD"))
		}
		for _, s := range strings.Split(spread, ",") {
			split += ",spread=" + s
		}
	}
	plays := slices.Contains(pass, "--mode=play")
	var file *clusterFile // nil: this server isn't one of a cluster
	if !alone && !check && !plays {
		f, err := readClusterFile(cmp.Or(clusterPath, clusterFileOf(args)))
		if err != nil {
			die(err)
		}
		if len(seeds) == 0 {
			seeds = f.join
		}
		if len(seeds) > 0 {
			file = f
		} else if f.key != nil || clusterPath != "" {
			die(fmt.Errorf("%s doesn't say where the servers are: it needs a line join = HOST:PORT", f.path))
		}
	}
	if file == nil && (address != "" || list || remove != "") {
		die(fmt.Errorf("--address, --servers and --remove need --join=HOST:PORT, or a file %s beside the program", clusterFileName))
	}
	if list || remove != "" {
		os.Exit(aboutServers(seeds, file, remove))
	}
	if split == "" && file == nil {
		if plays {
			die(errors.New("--mode=play is for one server: leave --join out (it plays on a copy of the journal)"))
		}
		die(errors.New("--groups=N needs --split=FIELD"))
	}
	if split == "" && n > 1 && len(seeds) == 0 {
		die(errors.New("--groups=N needs --split=FIELD"))
	}
	if len(args) != 1 {
		die(errors.New("want one program"))
	}
	if root == "" {
		root = defaultRoot()
	}
	g.root, g.journal = root, journal
	var err error
	if split != "" {
		if err = g.splitBy(split, descriptorSet); err != nil {
			die(err)
		}
	}
	journalGiven := journal
	journal = journalOf(journal, args[0], plays)
	g.journal = journal
	if check {
		if journal == "" {
			die(errors.New("--split=check:FIELD needs the journal of a server without --split"))
		}
		os.Exit(checkSplit(root, args[0], split, cmp.Or(n, defaultGroups), journal, pass))
	}
	if file != nil && journal == "" {
		die(errors.New("--journal=none isn't for servers that share the groups (--join=none: it runs alone)"))
	}
	if journal != "" {
		is, err := splitJournal(journal, split, n)
		if err != nil {
			die(err)
		}
		split, n = is.Split, is.Groups
		if plays { // (each group plays on a copy of its own, beside a server that runs)
			err = lockJournal(strings.TrimSuffix(journal, ".play") + ".play")
		} else {
			err = lockJournal(journal)
		}
		if err != nil {
			fmt.Fprintln(os.Stderr, "raisinserve:", err)
			os.Exit(1)
		}
		sayJournal(journalGiven, journal)
	}
	if file != nil {
		if secret != "" {
			die(fmt.Errorf("--secret isn't for servers that share the groups: the secret is in %s", file.path))
		}
		if address == "" {
			if address, err = ownAddress(seeds); err != nil {
				die(err)
			}
		}
		if file.key == nil {
			if address != seeds[0] {
				die(fmt.Errorf("%s has no secret, or isn't there: copy it from the first server (%s), which made it", file.path, seeds[0]))
			}
			file.join = seeds
			if err := file.found(); err != nil {
				die(err)
			}
			fmt.Fprintf(os.Stderr, "raisinserve: made %s: copy it to each other server, beside the program\n", file.path)
		}
	}
	if g.dir, err = os.MkdirTemp("", "raisin"); err != nil { // (short, as the paths of sockets must be)
		die(err)
	}
	if file != nil { // (the groups' processes read it there)
		secret = filepath.Join(g.dir, "secret")
		if err := writeSynced(secret, []byte(hex.EncodeToString(file.key)+"\n")); err != nil {
			die(err)
		}
	} else if secret == "" && journal != "" {
		secret = journal + ".secret"
	} else if secret == "" {
		secret = filepath.Join(g.dir, "secret") // (this run's)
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
		os.RemoveAll(g.dir)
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
	if file != nil {
		conf, err := secretTLS(sig.key)
		if err != nil {
			fail(err)
		}
		if g.cluster, err = newCluster(address, journal, conf, silence); err != nil {
			fail(fmt.Errorf("%v (--address=HOST:PORT is where the other servers reach this one)", err))
		}
		g.cluster.die, g.cluster.net.socket = fail, g.socket
		go g.cluster.net.accept()
		if err := g.cluster.enter(journal, seeds, split, n); err != nil {
			fail(err)
		}
		s, _ := g.cluster.now()
		split, n = s.Split, len(s.Groups)
		if err := g.splitBy(split, descriptorSet); err != nil {
			fail(err)
		}
		if split != "" && !g.one() && begunWhole(journal) {
			fail(errWhole(journal))
		}
	}
	if journal != "" {
		g.room = newRoom(journal, sayRoom)
		if s := g.state(); s != nil && g.room.diskCritical() && copiesFor(len(s.stay())) > 1 {
			fail(fmt.Errorf("the disk is nearly full (%s free): make room, then start it again (the others have its groups meanwhile)", mb(g.room.diskFree.Load())))
		}
	}
	n = cmp.Or(n, bestGroups())
	if journal != "" && !g.one() {
		if err := noteSplit(journal, groupsOf{split, n}); err != nil {
			fail(err)
		}
	}
	for k := 1; k <= n; k++ {
		gr := &group{g: g, number: k, proxied: g.proxy, conns: map[string]*grpc.ClientConn{}}
		gr.reach()
		g.all = append(g.all, gr)
	}
	var stopping atomic.Bool
	signals := make(chan os.Signal, 2)
	signal.Notify(signals, os.Interrupt, syscall.SIGTERM)
	exe, err := os.Executable()
	if err != nil {
		fail(err)
	}
	// argv is what group k is started with
	argv := func(k int) []string {
		of := fmt.Sprintf("--group=%d/%d", k, n)
		if g.one() { // (its program is that of a server that is alone)
			of = "--group=1"
		}
		argv := append([]string{of, "--secret=" + secret, "--proxy"}, pass...)
		argv = append(argv, "--addr=none")
		if listener != nil {
			argv[len(argv)-1] = "--addr=unix:" + g.socket(k, forBrowser)
		}
		if grpcListener != nil {
			argv = append(argv, "--grpc=unix:"+g.socket(k, forClient))
		}
		if journal != "" {
			argv = append(argv, "--journal="+g.journalOf(k))
		} else {
			argv = append(argv, "--journal=none")
		}
		return argv
	}
	gone := func(k int) func() {
		return func() {
			if !stopping.Load() {
				fail(fmt.Errorf("%s has ended", g.all[k-1]))
			}
		}
	}
	started := make(chan error, 1)
	removed := make(chan struct{}) // closed once this server is in no cluster any more
	if g.cluster != nil {
		var all sync.WaitGroup
		for _, gr := range g.all {
			all.Go(func() {
				gr.follow(func(is copyAt, founds bool) []string {
					own := []string{"--copy=" + address, "--copies_socket=" + g.socket(gr.number, 0)}
					if founds {
						own = append(own, "--copies_founds")
					}
					if is.Keeps {
						own = append(own, "--copies_keep")
					}
					return slices.Concat([]string{exe}, argv(gr.number), own, args)
				}, gone(gr.number), fail)
			})
		}
		go func() {
			all.Wait()
			// (they end too when this server stops, or one of its groups fails)
			if s, _ := g.cluster.now(); s.member(address) == nil {
				close(removed)
			}
		}()
		go func() { started <- g.cluster.ready() }()
	} else {
		go func() {
			start := func(k int) error {
				p, up, err := g.all[k-1].start(append(append([]string{exe}, argv(k)...), args[0]), gone(k))
				if err != nil {
					return err
				}
				select {
				case <-up:
					return nil
				case <-p.ended:
					return fmt.Errorf("group %d didn't start", k)
				}
			}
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
	}
	select {
	case err := <-started:
		if err == nil && listener != nil && !g.one() {
			err = g.startFronts(root, fronts, sig, args[0], pass)
		}
		if err != nil {
			fail(err)
		}
	case <-signals:
		stopping.Store(true)
		g.stop(os.Kill)
		os.RemoveAll(g.dir)
		os.Exit(1)
	}

	if journal != "" && !plays {
		if err := takeRequests(g.dir, journal, g.answerUpgrade); err != nil {
			fmt.Fprintln(os.Stderr, "raisinserve: warning: --upgrade will need the server stopped:", err)
		}
	}
	g.show()
	go g.shows()
	if g.one() {
		go g.tellsHealth()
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
	// The same once this server is removed from its cluster.
	var s os.Signal = syscall.SIGTERM
	status := 0
	select {
	case s = <-signals:
	case <-g.fullDisk():
		status = 1
	case <-removed:
		if err := g.cluster.left(journal); err != nil {
			fmt.Fprintln(os.Stderr, "raisinserve:", err)
		}
		say("servers: %s was removed: the others have its groups", address)
	}
	stopping.Store(true)
	done := make(chan struct{})
	if s == syscall.SIGTERM {
		g.health.Shutdown()
		go func() {
			var both sync.WaitGroup
			both.Go(func() {
				// (first the last requests are passed on: clients take a moment
				// to hear that this server takes no more)
				if g.cluster != nil {
					g.cluster.leave()
				}
				time.Sleep(leaving)
				for end := time.Now().Add(5 * time.Second); g.busy.Load() > 0 && time.Now().Before(end); time.Sleep(2 * time.Millisecond) {
				}
				g.stop(syscall.SIGTERM)
			})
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
	if journal != "" && !plays {
		os.Remove(serverFile(journal))
	}
	os.RemoveAll(g.dir)
	os.Exit(status)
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

// one says whether the servers have one group, which has all events (--join
// without --split): this process passes on every request to it.
func (g *groups) one() bool { return g.split == "" }

// journalOf is the journal of group k; if there is no other, the server's own,
// so that one that was alone, or is again, goes on from it.
func (g *groups) journalOf(k int) string {
	if g.one() {
		return g.journal
	}
	return fmt.Sprintf("%s.group%d", g.journal, k)
}

// begunWhole says whether there are events in journal that aren't split.
func begunWhole(journal string) bool {
	if _, err := os.Stat(journal + ".snapshot"); err == nil { // (after an upgrade, what came before is there)
		return true
	}
	st, err := os.Stat(journal)
	return err == nil && st.Size() > 0
}

func errWhole(journal string) error {
	return fmt.Errorf("%s was made by a server without --split, and its events can't be split (yet)", journal)
}

// splitJournal makes sure that journal's events were split as they are to be,
// and returns how, as far as that is known. (split "": as they were)
func splitJournal(journal, split string, n int) (groupsOf, error) {
	none := groupsOf{}
	path := journal + ".groups"
	data, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		if split != "" && begunWhole(journal) {
			return none, errWhole(journal)
		}
		return groupsOf{split, n}, nil
	} else if err != nil {
		return none, err
	}
	var was struct {
		groupsOf
		Servers string `json:"servers"`
	}
	if err := json.Unmarshal(data, &was); err != nil {
		return none, fmt.Errorf("%s: %v", path, err)
	}
	if was.Servers != "" {
		return none, fmt.Errorf("%s was made with --copies, which --join has replaced: remove it, and each FILE.groupK.copies, on the server that is to be the first", path)
	}
	if split != "" && split != was.Split || n != 0 && n != was.Groups {
		return none, fmt.Errorf("the events of %s were split with --split=%s --groups=%d, which can't be changed (yet)", journal, was.Split, was.Groups)
	}
	return was.groupsOf, nil
}

// noteSplit notes how journal's events are split.
func noteSplit(journal string, is groupsOf) error {
	if _, err := os.Stat(journal + ".groups"); err == nil {
		return nil // (as they are: splitJournal)
	}
	data, err := json.Marshal(is)
	if err != nil {
		return err
	}
	return writeSynced(journal+".groups", append(data, '\n'))
}

// splitBy reads --split's value: FIELD, then METHOD.FIELD for each method in
// whose request it has another name.
func (g *groups) splitBy(split, descriptorSet string) error {
	rt, err := routesOf(split, descriptorSet)
	if err != nil {
		return err
	}
	g.split, g.field = split, rt.field
	g.routes.Store(rt)
	return nil
}

func routesOf(split, descriptorSet string) (*routes, error) {
	rt := &routes{fields: map[string]string{}, methods: map[string]*method{}, spreads: map[string]int{}}
	names := map[string][]*method{}
	if descriptorSet != "" {
		files, err := readPool(descriptorSet)
		if err != nil {
			return nil, err
		}
		for _, m := range methods(files) {
			rt.methods[m.path] = m
			names[m.name] = append(names[m.name], m)
		}
	}
	parts := strings.Split(split, ",")
	if split == "" {
		parts = nil
	}
	for i, part := range parts {
		name, field, of := strings.Cut(part, ".")
		if i == 0 && !of && name != "" {
			rt.field = name
			continue
		}
		if a, ok := strings.CutPrefix(part, "affinity="); ok && i > 0 && a != "" && !strings.Contains(a, ".") {
			rt.affinity = a
			continue
		}
		if s, ok := strings.CutPrefix(part, "spread="); ok && i > 0 {
			value, count, named := strings.Cut(s, "=")
			if !named {
				value, count = "", s
			}
			k, err := strconv.Atoi(count)
			if err != nil || k < 1 || !named && rt.spread != 0 || named && value == "" {
				return nil, fmt.Errorf("--spread=%s: want N, then VALUE=N for each value of the --affinity field that is to have another number of groups", strings.TrimPrefix(s, "spread="))
			}
			if named {
				rt.spreads[value] = k
			} else {
				rt.spread = k
			}
			continue
		}
		if i == 0 || !of || field == "" {
			return nil, fmt.Errorf("--split=%s: want FIELD, or FIELD,METHOD.FIELD,... (and ,affinity=FIELD, ,spread=N)", split)
		}
		if names[name] == nil {
			return nil, fmt.Errorf("--split: %s: the descriptor set has no method %s", part, name)
		}
		for _, m := range names[name] {
			if m.input.Fields().ByName(protoreflect.Name(field)) == nil {
				return nil, fmt.Errorf("--split: %s: %s has no field %s", part, m.input.Name(), field)
			}
		}
		rt.fields[name] = field
	}
	if (rt.spread != 0 || len(rt.spreads) > 0) && (rt.affinity == "" || rt.spread == 0) {
		return nil, fmt.Errorf("--split=%s: --spread needs --affinity, and a number for every value first", split)
	}
	for _, m := range rt.methods {
		for _, fd := range []protoreflect.FieldDescriptor{rt.keyField(m), rt.affinityOf(m)} {
			if fd != nil && (fd.IsList() || fd.IsMap() || fd.Message() != nil) {
				return nil, fmt.Errorf("--split: %s.%s isn't one value", m.input.Name(), fd.Name())
			}
		}
	}
	return rt, nil
}

// affinityField is the field of m's requests that --affinity names, if they
// have no keyField: such a request goes to every group. Else nil.
func (g *routes) affinityField(m *method) protoreflect.FieldDescriptor {
	if g.affinity == "" || g.keyField(m) != nil {
		return nil
	}
	return m.input.Fields().ByName(protoreflect.Name(g.affinity))
}

// affinityOf is the field of m's requests that --affinity names, or nil.
func (g *routes) affinityOf(m *method) protoreflect.FieldDescriptor {
	if g.affinity == "" {
		return nil
	}
	return m.input.Fields().ByName(protoreflect.Name(g.affinity))
}

// spreading says whether --spread was given: then an event with the key needs
// the --affinity field too.
func (g *routes) spreading() bool { return g.spread != 0 }

// keyField is the field of m's requests that says which group, or nil.
func (g *routes) keyField(m *method) protoreflect.FieldDescriptor {
	name := g.field
	if other, ok := g.fields[m.name]; ok {
		name = other
	}
	return m.input.Fields().ByName(protoreflect.Name(name))
}

// of is the group of key, the field's value as text.
func (g *groups) of(key string) *group {
	return g.all[hashOf(key)%uint32(len(g.all))]
}

func hashOf(key string) uint32 {
	h := fnv.New32a()
	io.WriteString(h, key)
	return h.Sum32()
}

// withData are the groups that have the data of a, a value of the --affinity
// field: with --spread, as many as it says, from the one that a hashes to;
// else every group.
func (g *groups) withData(rt *routes, a string) []*group {
	if !rt.spreading() {
		return g.all
	}
	n := uint32(len(g.all))
	s := min(uint32(cmp.Or(rt.spreads[a], rt.spread)), n)
	out := make([]*group, s)
	for j := range s {
		out[j] = g.all[(hashOf(a)%n+j)%n]
	}
	return out
}

// ofBoth is the group of an event with key and a, the value of the --affinity
// field: with --spread, one of withData's, by key; else of's.
func (g *groups) ofBoth(rt *routes, key, a string) *group {
	if !rt.spreading() {
		return g.of(key)
	}
	some := g.withData(rt, a)
	return some[hashOf(key)%uint32(len(some))]
}

// socket is where the copy of group k that is here listens: for a client's
// gRPC, for a browser, or (any other kind) for the other copies.
func (g *groups) socket(k int, kind byte) string {
	name := "copies"
	switch kind {
	case forClient:
		name = "grpc"
	case forBrowser:
		name = "web"
	}
	return filepath.Join(g.dir, fmt.Sprintf("%d.%s", k, name))
}

// start runs argv for the group. up is closed once it answers; gone is called
// when it ends, unless it was told to (stops).
func (gr *group) start(argv []string, gone func()) (p *process, up chan struct{}, err error) {
	p = &process{ended: make(chan struct{}), cmd: exec.Command(argv[0], argv[1:]...)}
	p.cmd.Stdout = os.Stdout
	// (a Ctrl-C is for this process, which says when they are to stop)
	p.cmd.SysProcAttr = ownGroup()
	p.cmd.ExtraFiles = withLock()
	stderr, err := p.cmd.StderrPipe()
	if err != nil {
		return nil, nil, err
	}
	if p.alive, err = p.cmd.StdinPipe(); err != nil {
		return nil, nil, err
	}
	up = make(chan struct{})
	waits := 0 // for how many addresses to be said
	for _, a := range argv {
		if strings.HasPrefix(a, "--addr=unix:") || strings.HasPrefix(a, "--grpc=unix:") {
			waits++
		}
	}
	if waits == 0 {
		close(up)
	}
	gr.mu.Lock()
	defer gr.mu.Unlock()
	select {
	case <-gr.g.closing:
		return nil, nil, errors.New("the server is stopping")
	default:
	}
	if err := p.cmd.Start(); err != nil {
		return nil, nil, err
	}
	gr.here = p
	go func() {
		lines := bufio.NewReader(stderr)
		for {
			line, err := lines.ReadString('\n')
			switch {
			case strings.HasPrefix(line, "raisinserve: grpc://") || strings.HasPrefix(line, "raisinserve: http://"):
				if waits--; waits == 0 {
					close(up)
				}
			case strings.HasPrefix(line, runsRelease):
				gr.g.runs(gr, strings.TrimSpace(strings.TrimPrefix(line, runsRelease)))
			case line != "" && (gr.g.cluster == nil || gr.g.cluster.heard(gr.number, line)):
				if !gr.g.one() {
					line = fmt.Sprintf("group %d: %s", gr.number, line)
				}
				fmt.Fprintln(os.Stderr, strings.TrimRight(line, "\n"))
			}
			if err != nil {
				break
			}
		}
		p.cmd.Wait()
		gr.g.runs(gr, "")
		close(p.ended)
		if !p.stops.Load() {
			gone()
		}
	}()
	return p, up, nil
}

// stop sends every group s, and waits until they have ended.
func (g *groups) stop(s os.Signal) {
	select {
	case <-g.closing:
	default:
		close(g.closing)
	}
	var all []*process
	for _, gr := range g.all {
		gr.mu.Lock()
		if gr.here != nil {
			all = append(all, gr.here)
		}
		gr.mu.Unlock()
	}
	for _, p := range all {
		p.stops.Store(true)
		p.cmd.Process.Signal(s)
	}
	for _, p := range all {
		<-p.ended
	}
}

// ---- gRPC

// handle passes a client's request on to its group; or to each, if it is for a stream
// and doesn't say which: then the answer is all of their messages.
func (g *groups) handle(_ any, stream grpc.ServerStream) error {
	path, _ := grpc.MethodFromServerStream(stream)
	rt := g.routes.Load()
	m := rt.methods[path]
	if m == nil {
		return status.Errorf(codes.Unimplemented, "%s: there is no such method", path)
	}
	var in []byte
	if err := stream.RecvMsg(&in); err != nil {
		return err
	}
	to := g.all
	if fd := rt.keyField(m); fd != nil {
		req := dynamicpb.NewMessage(m.input)
		if err := proto.Unmarshal(in, req); err != nil {
			return status.Error(codes.InvalidArgument, err.Error())
		}
		if !rt.spreading() {
			to = []*group{g.of(req.Get(fd).String())}
		} else if af := rt.affinityOf(m); af == nil {
			return status.Errorf(codes.Unimplemented, "%s: its request has no field %s, which this server, with --spread, needs as well as %s to tell which group it is for", path, rt.affinity, fd.Name())
		} else if a := req.Get(af).String(); a == "" {
			return status.Errorf(codes.InvalidArgument, "%s: its request names no %s, which this server, with --spread, needs as well as %s to tell which group it is for", path, rt.affinity, fd.Name())
		} else {
			to = []*group{g.ofBoth(rt, req.Get(fd).String(), a)}
		}
	} else if af := rt.affinityField(m); !m.streaming && !g.one() && af != nil {
		req := dynamicpb.NewMessage(m.input)
		if err := proto.Unmarshal(in, req); err != nil {
			return status.Error(codes.InvalidArgument, err.Error())
		}
		return g.everyGroup(stream, m, in, g.withData(rt, req.Get(af).String()))
	} else if !m.streaming && !g.one() {
		return status.Errorf(codes.Unimplemented, "%s: its request has no field %s, so this server, which is split by it, can't tell which group it is for", path, g.field)
	}
	return g.pass(stream, m, in, to)
}

// everyGroup has each group of to take a request for m (one answer) that
// names only the --affinity field: it is answered once all have, with the
// first group's answer, or the first error that one of them gave. (Those that took
// it have it then: a client that sends it again has them take it twice,
// unless the program says `once`.)
func (g *groups) everyGroup(stream grpc.ServerStream, m *method, in []byte, to []*group) error {
	g.busy.Add(1)
	defer g.busy.Add(-1)
	ctx := stream.Context()
	if md, ok := metadata.FromIncomingContext(ctx); ok {
		md = md.Copy()
		for k := range md {
			if strings.HasPrefix(k, ":") || strings.HasPrefix(k, "grpc-") || k == "content-type" || k == "user-agent" || k == "te" {
				delete(md, k)
			}
		}
		ctx = metadata.NewOutgoingContext(ctx, md)
	}
	outs := make([][]byte, len(to))
	errs := make([]error, len(to))
	var wg sync.WaitGroup
	for i, gr := range to {
		wg.Add(1)
		go func() {
			defer wg.Done()
			s, err := gr.open(ctx, &grpc.StreamDesc{}, m.path)
			if err == nil {
				if err = s.SendMsg(&in); err == io.EOF {
					err = nil // (RecvMsg says why)
				}
			}
			if err == nil {
				err = s.RecvMsg(&outs[i])
			}
			errs[i] = err
		}()
	}
	wg.Wait()
	for _, err := range errs {
		if err != nil {
			return err
		}
	}
	return stream.SendMsg(&outs[0])
}

// pass has the groups `to` answer a request for m, whose message is in.
func (g *groups) pass(stream grpc.ServerStream, m *method, in []byte, to []*group) error {
	path := m.path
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
		g.busy.Add(1)
		defer g.busy.Add(-1)
		var out []byte
		s, err := to[0].open(ctx, &grpc.StreamDesc{}, path)
		if err != nil {
			return err
		}
		if err := s.SendMsg(&in); err != nil && err != io.EOF { // (EOF: RecvMsg says why)
			return err
		}
		if err := s.RecvMsg(&out); err != nil {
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
			from, err := gr.open(ctx, &grpc.StreamDesc{ServerStreams: true}, path)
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

// open begins a request to the group. The server whose copy leads may go just then: as
// long as nothing was sent, it is begun again.
func (gr *group) open(ctx context.Context, desc *grpc.StreamDesc, path string) (grpc.ClientStream, error) {
	limit := time.Now().Add(holding)
	for {
		conn, err := gr.conn(ctx)
		if err != nil {
			return nil, err
		}
		s, err := conn.NewStream(ctx, desc, path)
		if err == nil || ctx.Err() != nil || status.Code(err) != codes.Unavailable || time.Now().After(limit) {
			return s, err
		}
		time.Sleep(5 * time.Millisecond)
	}
}

// conn is a connection for a request to the group: to its copy here, or to the
// server whose copy leads. It waits a little for one, so that a request isn't
// refused that hasn't been sent.
func (gr *group) conn(ctx context.Context) (*grpc.ClientConn, error) {
	c := gr.g.cluster
	if c == nil {
		return gr.connTo("")
	}
	ctx, cancel := context.WithTimeout(ctx, holding)
	defer cancel()
	for {
		if to := c.target(gr.number, false); to != "" {
			conn, err := gr.connTo(to)
			if err != nil {
				return nil, err
			}
			at := conn.GetState()
			if at == connectivity.Ready {
				return conn, nil
			}
			conn.Connect()
			soon, cancel := context.WithTimeout(ctx, 100*time.Millisecond)
			conn.WaitForStateChange(soon, at)
			cancel()
		} else {
			time.Sleep(20 * time.Millisecond)
		}
		if ctx.Err() != nil {
			return nil, status.Errorf(codes.Unavailable, "no server that has %s can be reached", gr)
		}
	}
}

// connTo is the connection to the group's copy at a server; "": here.
func (gr *group) connTo(server string) (*grpc.ClientConn, error) {
	if c := gr.g.cluster; c != nil && server == c.name {
		server = ""
	}
	gr.mu.Lock()
	defer gr.mu.Unlock()
	if conn := gr.conns[server]; conn != nil {
		return conn, nil
	}
	conn, err := grpc.NewClient(fmt.Sprintf("passthrough:///group %d", gr.number), grpc.WithTransportCredentials(insecure.NewCredentials()), // (copynet.go encrypts)
		grpc.WithDefaultCallOptions(grpc.ForceCodec(rawCodec{})),
		grpc.WithContextDialer(func(ctx context.Context, _ string) (net.Conn, error) { return gr.dial(ctx, server, forClient) }),
		grpc.WithConnectParams(grpc.ConnectParams{Backoff: backoff.Config{BaseDelay: 50 * time.Millisecond, Multiplier: 1.5, Jitter: 0.2, MaxDelay: 300 * time.Millisecond}, MinConnectTimeout: 4 * time.Second}))
	if err == nil {
		gr.conns[server] = conn
	}
	return conn, err
}

// dial connects to the group's copy at a server; "": here.
func (gr *group) dial(ctx context.Context, server string, kind byte) (net.Conn, error) {
	if server == "" {
		return new(net.Dialer).DialContext(ctx, "unix", gr.g.socket(gr.number, kind))
	}
	return gr.g.cluster.dial(server, gr.number, kind)
}

// toCopy sends requests for pages to the group's copies: to one that leads, or,
// if read, to any that has the program, rather the one here.
type toCopy struct {
	*http.Transport
	gr   *group
	read bool
	last *atomic.Value // the server that the last one went to
}

func (t toCopy) RoundTrip(r *http.Request) (*http.Response, error) {
	if c := t.gr.g.cluster; c != nil {
		if to := c.target(t.gr.number, t.read); t.last.Swap(to) != to {
			t.CloseIdleConnections() // (those are to another)
		}
	}
	return t.Transport.RoundTrip(r)
}

// reach sets how the group's web address is reached.
func (gr *group) reach() {
	carrier := func(read bool) toCopy {
		return toCopy{gr: gr, read: read, last: new(atomic.Value), Transport: &http.Transport{
			DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
				c := gr.g.cluster
				if c == nil {
					return gr.dial(ctx, "", forBrowser)
				}
				for limit := time.Now().Add(holding); ; time.Sleep(50 * time.Millisecond) {
					to, err := c.target(gr.number, read), error(errNotThere)
					if to != "" {
						var conn net.Conn
						if to == c.name {
							to = ""
						}
						if conn, err = gr.dial(ctx, to, forBrowser); err == nil {
							return conn, nil
						}
					}
					if ctx.Err() != nil || time.Now().After(limit) {
						return nil, err
					}
				}
			},
			MaxIdleConnsPerHost: 64,
			IdleConnTimeout:     30 * time.Second,
			DisableCompression:  true,
		}}
	}
	gr.http = &http.Client{Transport: carrier(true)}
	gr.web = gr.proxy(carrier(false))
	gr.pages = gr.proxy(carrier(true))
}

// proxy passes on requests from outside.
func (gr *group) proxy(by http.RoundTripper) *httputil.ReverseProxy {
	return &httputil.ReverseProxy{
		Transport: by,
		Rewrite: func(r *httputil.ProxyRequest) {
			r.Out.URL.Scheme, r.Out.URL.Host = "http", "group"
			r.Out.Host = r.In.Host
			r.Out.Header["X-Forwarded-For"] = r.In.Header["X-Forwarded-For"]
			r.SetXForwarded()
			if gr.proxied { // (what the proxy in front of this server says)
				for _, h := range []string{"X-Forwarded-Host", "X-Forwarded-Proto"} {
					if v := r.In.Header[h]; v != nil {
						r.Out.Header[h] = v
					}
				}
			}
		},
		ErrorHandler: func(w http.ResponseWriter, r *http.Request, err error) {
			if r.Context().Err() == nil {
				say("%s: %v", gr, err)
			}
			unavailable(w, fmt.Errorf("%s can't be reached", gr))
		},
	}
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
	if g.one() {
		if readable(r) {
			g.all[0].pages.ServeHTTP(w, r)
		} else {
			g.all[0].web.ServeHTTP(w, r)
		}
		return
	}
	reads := r.Method == http.MethodGet || r.Method == http.MethodHead
	if reads && (readable(r) || strings.Contains(lastPart(r.URL.Path), ".")) { // (/admin/style.css)
		g.front(w, r)
		return
	}
	rt := g.routes.Load()
	affinity := rt.affinity
	var posted []byte // (read here, and again by the group)
	if !reads && (r.URL.Query()[g.field] == nil || affinity != "") {
		body, err := io.ReadAll(r.Body)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		posted = body
	}
	key, has := requestValue(r, posted, g.field)
	a, hasA := "", false
	if affinity != "" && !reads {
		a, hasA = requestValue(r, posted, affinity)
	}
	if !has && hasA {
		g.everyGroupHTTP(w, r, posted, g.withData(rt, a))
		return
	}
	if !has {
		http.Error(w, fmt.Sprintf("This server is split by %s: say which, as in %s?%s=...", g.field, r.URL.Path, g.field), http.StatusBadRequest)
		return
	}
	if rt.spreading() && (!hasA || a == "") {
		http.Error(w, fmt.Sprintf("This server is split by %s, with --spread: say %s as well, as in %s?%s=...&%s=...", g.field, affinity, r.URL.Path, g.field, affinity), http.StatusBadRequest)
		return
	}
	g.ofBoth(rt, key, a).web.ServeHTTP(w, r)
}

// requestValue is the value of field in r: in its address, or else in what it
// posted (body, read: r.Body is left to read it again), a form's or JSON's.
func requestValue(r *http.Request, body []byte, field string) (string, bool) {
	if v := r.URL.Query()[field]; v != nil {
		return v[0], true
	}
	if body == nil {
		return "", false
	}
	defer func() { r.Body = io.NopCloser(bytes.NewReader(body)) }()
	r.Body = io.NopCloser(bytes.NewReader(body))
	r.PostForm = nil
	if err := r.ParseForm(); err == nil {
		if v := r.PostForm[field]; v != nil {
			return v[0], true
		}
	}
	if fields := map[string]any{}; strings.HasPrefix(r.Header.Get("Content-Type"), "application/json") && json.Unmarshal(body, &fields) == nil {
		if text, ok := fields[field].(string); ok {
			return text, true
		}
	}
	return "", false
}

// everyGroupHTTP has each group of to take a form or POST that names only
// the --affinity field, as everyGroup a gRPC request: it is
// answered once all have, with the first group's answer, or the first that
// failed.
func (g *groups) everyGroupHTTP(w http.ResponseWriter, r *http.Request, body []byte, to []*group) {
	g.busy.Add(1)
	defer g.busy.Add(-1)
	got := make([]*httptest.ResponseRecorder, len(to))
	var all sync.WaitGroup
	for i, gr := range to {
		got[i] = httptest.NewRecorder()
		req := r.Clone(r.Context())
		req.Body = io.NopCloser(bytes.NewReader(body))
		all.Go(func() { gr.web.ServeHTTP(got[i], req) })
	}
	all.Wait()
	answer := got[0]
	for _, res := range got {
		if res.Code >= 400 {
			answer = res
			break
		}
	}
	maps.Copy(w.Header(), answer.Header())
	w.WriteHeader(answer.Code)
	w.Write(answer.Body.Bytes())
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
	f.gone = nil
	res, body, err := f.sv.call("handle", req)
	// Each group is asked for what the page needs as it turns out to. If one
	// took an event in between, the page is made again, and gets all of that
	// at once.
	for tries := 0; err != nil && f.moved && tries < 10; tries++ {
		if err = f.again(); err == nil {
			res, body, err = f.sv.call("handle", req)
		}
	}
	gone := f.gone
	g.fronts <- f
	if gone != nil {
		unavailable(w, gone)
		return
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	rd, _ := res.(map[string]any)
	writePage(w, rd, body)
}

// config is what a group's server was started with: one's that is here, or
// else another server's, and then with the files of the release that it runs.
func (g *groups) config(program string, given []string) (map[string]any, error) {
	of := g.all[0]
	here := g.cluster == nil
	for _, gr := range g.all {
		if !here && g.cluster.target(gr.number, true) == g.cluster.name {
			of, here = gr, true
		}
	}
	text, err := of.asked("config", "")
	if err != nil {
		return nil, err
	}
	conf := map[string]any{}
	if err := json.Unmarshal([]byte(text), &conf); err != nil {
		return nil, err
	}
	if here {
		// (what the group is served from may be beside its journal, which
		// goes when the group moves to another server)
		if g.cluster != nil && conf["resume"] == true {
			err = g.siteFrom(of, conf)
		}
		return conf, err
	}
	templates := filepath.Dir(program)
	for _, a := range given {
		if v, ok := strings.CutPrefix(a, "--templates="); ok {
			templates = v
		}
	}
	conf["data"] = templates
	return conf, g.siteFrom(of, conf)
}

// startFronts starts n processes that make pages, of the release that the
// groups run; and others once they run another.
func (g *groups) startFronts(root string, n int, sig *signer, program string, given []string) error {
	conf, err := g.config(program, given)
	if err != nil {
		return err
	}
	if g.fronts, err = g.newFronts(root, n, sig, conf); err != nil {
		return err
	}
	g.shown.pages, _ = conf["release"].(string)
	g.shown.again = func() error {
		conf, err := g.config(program, given)
		if err != nil {
			return err
		}
		news, err := g.newFronts(root, n, sig, conf)
		if err != nil {
			return err
		}
		for range n {
			old := <-g.fronts // (once it has made its page)
			g.fronts <- <-news
			old.sv.stop()
		}
		g.shown.pages, _ = conf["release"].(string)
		return nil
	}
	return nil
}

// newFronts are n such processes, started with a group's conf.
func (g *groups) newFronts(root string, n int, sig *signer, conf map[string]any) (chan *front, error) {
	// (as a group's, but that it runs nothing)
	for _, k := range []string{"keys", "releases", "resume", "feed"} {
		delete(conf, k)
	}
	conf["id"] = fmt.Sprintf("%x", time.Now().UnixNano())
	conf["journal"] = ""
	conf["split"] = g.field
	if rt := g.routes.Load(); rt.affinity != "" {
		conf["affinity"] = rt.affinity
		every := []any{}
		for _, m := range rt.methods {
			if rt.affinityField(m) != nil {
				every = append(every, m.name+"_request")
			}
		}
		conf["broadcast"] = every
		conf["spread"] = rt.spreading()
	}
	nowFn := func() float64 {
		if t, err := time.Parse(time.RFC3339, g.now); err == nil {
			return float64(t.UnixNano()) / 1e9
		}
		return float64(time.Now().UnixNano()) / 1e9
	}
	fronts := make(chan *front, n)
	came := make(chan error, n)
	for i := range n {
		go func() {
			f := &front{g: g}
			rest := answers(nowFn, sig)
			sv, err := startServeRay(root, false, false, nil, func(q, arg string) (*string, error) {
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
				fronts <- f
			} else {
				err = fmt.Errorf("pages, %d: %v", i+1, err)
			}
			came <- err
		}()
	}
	var err error
	for range n {
		if e := <-came; e != nil {
			err = e
		}
	}
	return fronts, err
}

// answer answers what a page needs of the groups. false: it is something else.
func (f *front) answer(q, arg string) (*string, error, bool) {
	switch q {
	case "members_of", "first_members_of": // (first: of a relation that each group has a copy of)
		of := f.g.all
		if q == "first_members_of" {
			of = of[:1]
		}
		if err := f.need(of, []string{arg}, nil); err != nil {
			return nil, err, true
		}
		texts := []string{}
		for _, gr := range of {
			texts = append(texts, f.has[gr].Members[arg])
		}
		text := strings.Join(texts, "\n")
		return &text, nil, true
	case "ask_group": // (KEY, or KEY\nVALUE of the --affinity field)
		key, a, hasA := strings.Cut(arg, "\n")
		rt := f.g.routes.Load()
		if rt.spreading() && (!hasA || a == "") {
			return nil, fmt.Errorf("with --spread, a component is asked by %s as well as %s", rt.affinity, f.g.field), true
		}
		f.next = f.g.ofBoth(rt, key, a)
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
	f.moved = false
	if err := errors.Join(errs...); err != nil {
		if errors.Is(err, errNotThere) {
			f.gone = err
		}
		return err
	}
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
	err := errors.Join(errs...)
	if errors.Is(err, errNotThere) {
		f.gone = err
	}
	return err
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
	if err := json.Unmarshal([]byte(text), s); err != nil {
		return nil, err
	}
	gr.g.ran(s.Release)
	return s, nil
}

// asked asks the group something that answerFront answers. If it can't be
// reached, or no copy of it leads, that is asked again, for a while.
func (gr *group) asked(what, arg string) (string, error) {
	for limit := time.Now().Add(holding); ; time.Sleep(20 * time.Millisecond) {
		text, again, err := gr.askOnce(what, arg)
		if err == nil || !again || time.Now().After(limit) {
			return text, err
		}
	}
}

func (gr *group) askOnce(what, arg string) (text string, again bool, err error) {
	req, err := http.NewRequest(http.MethodPost, "http://group"+strings.Replace(inGroups, "%", "%25", 1)+what, strings.NewReader(arg))
	if err != nil {
		return "", false, err
	}
	res, err := gr.http.Do(req)
	if err != nil {
		return "", true, fmt.Errorf("group %d: %w: %v", gr.number, errNotThere, err)
	}
	defer res.Body.Close()
	body, err := io.ReadAll(res.Body)
	if err != nil {
		return "", true, fmt.Errorf("group %d: %w: %v", gr.number, errNotThere, err)
	}
	if res.StatusCode == http.StatusServiceUnavailable {
		return "", true, fmt.Errorf("group %d: %w: %s", gr.number, errNotThere, strings.TrimSpace(string(body)))
	}
	if res.StatusCode != http.StatusOK {
		return "", false, fmt.Errorf("group %d: %s", gr.number, strings.TrimSpace(string(body)))
	}
	return string(body), false, nil
}

// errNotThere: a group doesn't answer now.
var errNotThere = errors.New("it can't be reached")

// answerFront answers what the server in front of the groups asks this one, a
// group. config is what it was started with (serve.ray's start()). It returns
// false, having done nothing, if another copy of the group is to.
func answerFront(w http.ResponseWriter, r *http.Request, takes func() bool, mu *programLock, sv *serveRay, rs *readers, root, journal, release string, config map[string]any) bool {
	var body []byte
	arg, err := io.ReadAll(r.Body)
	if err == nil {
		switch strings.TrimPrefix(r.URL.Path, inGroups) {
		case "config":
			its := maps.Clone(config)
			its["release"] = release
			body, err = json.Marshal(its)
		case "site":
			var s *site
			if s, err = siteOf(root, journal); err == nil {
				body, err = json.Marshal(s)
			}
		case "state":
			var want [2][]string
			var s *state
			if err = json.Unmarshal(arg, &want); err == nil {
				s, err = stateOf(want[0], want[1], takes, mu, sv, rs)
			}
			if err == errNotLeading {
				return false
			}
			if err == nil {
				s.At = fmt.Sprint(config["id"], " ", s.At)
				s.Release = release
				body, err = json.Marshal(s)
			}
		default:
			err = errors.New("there is no " + r.URL.Path)
		}
	}
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return true
	}
	w.Write(body)
	return true
}

// stateOf is what this server, a group, has of the relations names, and its
// answers to the components asked.
func stateOf(names, asked []string, takes func() bool, mu *programLock, sv *serveRay, rs *readers) (*state, error) {
	for _, ask := range asked {
		if !asks(ask) || strings.Contains(ask, "\n") {
			return nil, errors.New("only a component can be asked")
		}
	}
	names, asked = append([]string{}, names...), append([]string{}, asked...) // (not null, in JSON)
	if len(asked) == 0 && takes() {
		if _, body, at, done := rs.callAt("part", names, asked); done {
			return partOf(names, asked, body, at)
		}
	}
	mu.Lock()
	defer mu.Unlock()
	if !takes() {
		return nil, errNotLeading
	}
	at, body, err := sv.call("part", names, asked)
	if err != nil {
		return nil, err
	}
	if rs != nil {
		rs.mu.Lock()
		at = rs.at // (as a reader counts)
		rs.mu.Unlock()
	}
	return partOf(names, asked, body, at)
}

// partOf reads what serve/main.ray's part gave.
func partOf(names, asked []string, body []byte, at any) (*state, error) {
	s := &state{At: fmt.Sprint(at), Members: map[string]string{}, Said: map[string]string{}}
	line := func() string {
		text, rest, _ := bytes.Cut(body, []byte("\n"))
		body = rest
		return string(text)
	}
	for _, name := range names {
		s.Members[name] = line()
	}
	for _, ask := range asked {
		n, err := strconv.Atoi(line())
		if err != nil {
			return nil, err
		}
		var said strings.Builder
		for range n {
			said.WriteString(line() + "\n")
		}
		s.Said[ask] = said.String()
	}
	return s, nil
}
