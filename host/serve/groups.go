// The program run once for each group of keys (--independent-by=FIELD --groups=N;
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
// With --related-by=FIELD2 as well (#259), a gRPC request that has no
// independent key but has FIELD2 goes to every group: --independent-by=order_id
// --related-by=symbol has each group take some of the orders, and all of them the
// prices, which only name the symbol. It is answered once every group has taken
// it, with the first group's answer. So is a form that names only FIELD2. The
// keys, of which there may be several: keys.go.
//
// With --spread=S too, only S groups have the data of one value of FIELD2: an
// event with both keys goes to one of its value's S groups, chosen by FIELD,
// and one with only FIELD2 to those S. --spread=1,ACME=4 gives the busy ACME
// 4 groups, and each other symbol 1.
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
	parted   bool       // the events are split by keys; else one group has all (one)
	routing  sync.Mutex // held while routes, or what makes the pages, is replaced
	routes   atomic.Pointer[routes]
	at       atomic.Pointer[layout] // which groups there are, and are to be asked (divide.go)
	health   *health.Server
	closing  chan struct{} // closed: the server is stopping
	fronts   chan *front   // those that make no page now
	now      string        // --now
	proxy    bool          // --proxy
	busy     atomic.Int64  // how many requests with one answer are being passed on
	cluster  *cluster      // nil: this server has every group, and no others
	root     string        // --root
	dir      string        // where the groups' sockets are
	journal  string        // --journal
	first    chan struct{} // closed once a group runs, which may have had to compile the program
	up       sync.Once     // (closes it)
	begun    atomic.Bool   // a group is being started
	shown    shown         // which release the pages are of (groupupgrade.go)
	asked    sync.Mutex    // held while the groups are upgraded
	room     *room         // the disk and memory here (room.go), or nil
	load     *ledger       // what this server notes of how it does (load.go), or nil
	relating sync.Mutex    // held while groups are to take a request that all do (related.go)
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

	takingMu sync.Mutex
	toTake   []toTake // the requests of all groups that it hasn't been given (related.go)
	taking   bool     // it is being given some
	known    int      // the newest division of it that this server knows, for those (shares)
	half     *group   // it was just divided, and this is the other half,
	only     string   // ... of what has this value of the related key ("": all)
	holds    bool     // it is just that half: it is given nothing yet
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
	force int         // ... place.Force, when it was started
}

// front is a process that makes pages (serve/serve.ray's, which runs no
// program here).
type front struct {
	g     *groups
	sv    *serveRay
	next  *group            // the one that its next component is asked of
	has   map[*group]*state // what the page that it makes was given of each group
	gone  error             // a group that it needs can't be reached
	at    *layout           // the groups, as it began
	stale *group            // one was divided since
	moved bool              // the last call failed since a group was at another moment
}

// state is a part of what a group has, all of it at one moment.
type state struct {
	At      string            `json:"at"`      // which moment: which process says so, and how many events it had taken
	Members map[string]string `json:"members"` // of relations, by name, as source
	Release string            `json:"release"` // which one it runs: madeOf's
	Epoch   int               `json:"epoch"`   // the newest division of the group that this is after
	Said    map[string]string `json:"said"`    // the program's lines for a component that was asked (`.ask of("x")`)
}

// groupsOf is what a journal's FILE.groups says: how its events were split.
type groupsOf struct {
	Split  string `json:"split"` // keys.go's text
	Groups int    `json:"groups"`
	// Divided is how many were made of those, by division (divide.go), of a cluster
	Divided int `json:"divided,omitempty"`
}

// runGroups is main() for a server with --independent-by. It doesn't return.
func runGroups(args []string) {
	addr, grpcAddr, split, journal, descriptorSet, secret, clusterPath := "localhost:8080", "", "", "", "", "", ""
	seeds, alone, address, remove, list, silence := []string{}, false, "", "", false, 300*time.Millisecond
	n, fronts, root, related, spread := 0, 1, "", "", ""
	var backups, replace *int // (nil: not said)
	failsOver, failsAt, accept, load, balance, divide, divideOnly := false, "", false, false, "", 0, ""
	pass := []string{} // what each group is given
	g := &groups{shown: shown{changed: make(chan struct{}, 1)}, health: health.NewServer(), closing: make(chan struct{}), first: make(chan struct{})}
	die := func(err error) {
		fmt.Fprintln(os.Stderr, "raisinserve:", err)
		os.Exit(2)
	}
	for ; len(args) > 0 && strings.HasPrefix(args[0], "--"); args = args[1:] {
		name, v, _ := strings.Cut(args[0], "=")
		switch name {
		case "--independent-by":
			split = v
		case "--related-by":
			related = v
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
		case "--failover":
			failsOver, failsAt = true, v
		case "--load":
			load = true
		case "--balance":
			if balance = v; !slices.Contains([]string{"on", "off", "now"}, v) {
				die(errors.New("--balance: want on, off or now"))
			}
		case "--divide":
			var err error
			k, only, _ := strings.Cut(v, ",")
			if divide, err = strconv.Atoi(k); err != nil || divide < 1 {
				die(errors.New("--divide=K or --divide=K,VALUE: want a group's number, and a value of the related key"))
			}
			divideOnly = only
		case "--accept-loss":
			accept = true
		case "--replace-after":
			after, err := time.ParseDuration(v)
			if v == "off" {
				after, err = 0, nil
			}
			if err != nil || after < 0 || after > 0 && after < 5*time.Second {
				die(errors.New("--replace-after=TIME: want 5m, 1h, ... or off"))
			}
			n := int(after.Seconds())
			replace = &n
		case "--backups":
			b, err := strconv.Atoi(v)
			if err != nil || b < 0 || b > maxBackups {
				die(fmt.Errorf("--backups=N: want a number, 0 to %d", maxBackups))
			}
			backups = &b
		case "--rollback", "--upgrade", "--backup", "--restore", "--until":
			die(fmt.Errorf("%s can't be used with --independent-by (yet)", name))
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
			case "--backups_timeout":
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
	if related != "" {
		if split == "" {
			die(errors.New("--related-by=FIELD needs --independent-by=FIELD"))
		}
		split += ",related=" + related
	}
	if spread != "" {
		if related == "" {
			die(errors.New("--spread=N needs --related-by=FIELD"))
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
	if accept && !failsOver {
		die(errors.New("--accept-loss is for --failover"))
	}
	if file == nil && (address != "" || list || remove != "" || failsOver || backups != nil || replace != nil || balance != "" || divide != 0) {
		die(fmt.Errorf("--address, --servers, --remove, --backups, --replace-after, --divide and --failover need --join=HOST:PORT, or a file %s beside the program", clusterFileName))
	}
	if load && file == nil {
		if len(args) > 0 {
			journal = journalOf(journal, args[0], false)
		}
		os.Exit(aboutLoad(nil, nil, journal))
	}
	if list || remove != "" || failsOver || load || balance == "now" || divide != 0 {
		os.Exit(aboutServers(seeds, file, remove, failsOver, failsAt, accept, load, balance == "now", divide, divideOnly))
	}
	if split == "" && file == nil {
		if plays {
			die(errors.New("--mode=play is for one server: leave --join out (it plays on a copy of the journal)"))
		}
		die(errors.New("--groups=N needs --independent-by=FIELD"))
	}
	if split == "" && n > 1 && len(seeds) == 0 {
		die(errors.New("--groups=N needs --independent-by=FIELD"))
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
	split = keysText(split)
	want := split // (the journal, or the cluster, may have been split with fewer keys)
	journalGiven := journal
	journal = journalOf(journal, args[0], plays)
	g.journal = journal
	if check {
		if journal == "" {
			die(errors.New("--independent-by=check:FIELD needs the journal of a server without --independent-by"))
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
		if is.Divided > 0 && file == nil {
			die(fmt.Errorf("the events of %s are those of a cluster that divided some of its groups: start it with --join (its own address, if it is to be alone)", journal))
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
		if split != "" && split != want {
			if err := g.splitBy(split, descriptorSet); err != nil {
				die(err)
			}
		}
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
		g.cluster.noted = func() []loadLine { return g.load.all() } // (none yet, at first)
		g.cluster.group = func(k int) *group {
			if l := g.at.Load(); l != nil && k <= len(l.all) {
				return l.all[k-1]
			}
			return nil
		}
		go g.cluster.net.accept()
		if err := g.cluster.enter(journal, seeds, split, n, backups); err != nil {
			fail(err)
		}
		s, _ := g.cluster.now()
		split, n = s.Split, s.base()
		if err := g.splitBy(split, descriptorSet); err != nil {
			fail(err)
		}
		if !g.one() && begunWhole(journal) {
			fail(errWhole(journal))
		}
	}
	if journal != "" {
		g.room = newRoom(journal, sayRoom)
		if c := g.cluster; c != nil {
			arrives := func() bool { return c.arrives() }
			g.room.arriving.Store(&arrives)
			c.mu.Lock()
			c.room = g.room
			c.mu.Unlock()
			go g.clears()
		}
		if s := g.state(); s != nil && g.room.diskCritical() && s.copies() > 1 {
			fail(fmt.Errorf("the disk is nearly full (%s free): make room, then start it again (the others have its groups meanwhile)", mb(g.room.diskFree.Load())))
		}
	}
	n = cmp.Or(n, bestGroups())
	if journal != "" && !plays && !g.one() {
		if err := g.notes(split, n); err != nil {
			fail(err)
		}
	}
	if journal != "" && !plays {
		g.load = newLedger(journal, g.room, nil, g.here)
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
		of := []string{fmt.Sprintf("--group=%d/%d", k, n)}
		if g.one() { // (its program is that of a server that is alone)
			of[0] = "--group=1"
		} else if k > n { // (it begins as the one that it is half of)
			s, _ := g.cluster.now()
			of = append(of, fmt.Sprintf("--group_of=%d", rootOf(k, n, s.Divisions)))
		}
		argv := append(of, []string{"--secret=" + secret, "--proxy"}...)
		argv = append(append(argv, pass...), "--addr=none")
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
				fail(fmt.Errorf("%s has ended", g.every()[k-1]))
			}
		}
	}
	started := make(chan error, 1)
	removed := make(chan struct{}) // closed once this server is in no cluster any more
	if g.cluster != nil {
		var all sync.WaitGroup
		follow := func(gr *group) {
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
		s, _ := g.cluster.now()
		g.lays(s, follow)
		all.Go(func() { g.watches(follow) })
		go func() {
			all.Wait()
			// (they end too when this server stops, or one of its groups fails)
			if s, _ := g.cluster.now(); s.member(address) == nil {
				close(removed)
			}
		}()
		go func() { started <- g.cluster.ready() }()
	} else {
		g.lays(&clusterState{Groups: make([]place, n)}, func(*group) {})
		go func() {
			start := func(k int) error {
				p, up, err := g.every()[k-1].start(append(append([]string{exe}, argv(k)...), args[0]), gone(k))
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
		} else if rt := g.routes.Load(); err == nil && !g.one() && len(rt.unknown) > 0 {
			err = errUnknown(rt)
		}
		if err == nil && want != "" && !g.one() {
			err = g.grow(want, journal != "" && !plays)
		}
		if err == nil && backups != nil && g.cluster != nil {
			err = g.cluster.backs(*backups)
		}
		if err == nil && replace != nil && g.cluster != nil {
			err = g.cluster.replaces(*replace)
		}
		if err == nil && balance != "" && g.cluster != nil {
			err = g.cluster.balanceIs(balance)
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
	} else if g.cluster != nil {
		go g.follows()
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
					g.cluster.handOff(time.Now().Add(5 * time.Second))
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
	g.load.close()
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

// checkSplit is main() for --independent-by=check:FIELD: it returns the exit status.
func checkSplit(root, program, split string, n int, journal string, given []string) int {
	argv := []string{filepath.Join(root, "host", "splitcheck.mjs"), "--keys=" + split, fmt.Sprintf("--groups=%d", n), "--journal=" + journal}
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
// without --independent-by): this process passes on every request to it.
func (g *groups) one() bool { return !g.parted }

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
	return fmt.Errorf("%s was made by a server without --independent-by, and its events can't be split (yet)", journal)
}

// splitJournal makes sure that journal's events were split as they are to be,
// or that keys can be added (grow, once it runs), and returns how they were, as
// far as that is known. (split "": as they were)
func splitJournal(journal, split string, n int) (groupsOf, error) {
	none := groupsOf{}
	path := journal + ".groups"
	data, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		if split != "" && begunWhole(journal) {
			return none, errWhole(journal)
		}
		return groupsOf{Split: split, Groups: n}, nil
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
	was.Split = keysText(was.Split)
	if n != 0 && n != was.Groups {
		return none, fmt.Errorf("the events of %s were split with %s --groups=%d, and the number of groups can't be changed (yet)", journal, keysOptions(was.Split), was.Groups)
	}
	return was.groupsOf, nil
}

// noteSplit notes how journal's events are split.
func noteSplit(journal string, is groupsOf) error {
	data, err := json.Marshal(is)
	if err != nil {
		return err
	}
	data = append(data, '\n')
	if had, err := os.ReadFile(journal + ".groups"); err == nil && bytes.Equal(had, data) {
		return nil
	}
	return writeSynced(journal+".groups", data)
}

// splitBy has the events be split as the text of the keys says ("": not).
func (g *groups) splitBy(split, descriptorSet string) error {
	rt, err := routesOf(split, descriptorSet)
	if err != nil {
		return err
	}
	g.parted = split != ""
	g.routes.Store(rt)
	return nil
}

// of is the group of key, the field's value as text, of the first ones.
func (l *layout) of(key string) *group {
	return l.all[hashOf(key)%uint32(l.base)]
}

func hashOf(key string) uint32 {
	h := fnv.New32a()
	io.WriteString(h, key)
	return h.Sum32()
}

// withData are the groups that have the data of a, a value of the --related-by
// field: with --spread, as many as it says, from the one that a hashes to;
// else every group. And the halves of those that were divided.
func (l *layout) withData(rt *routes, a string) []*group {
	return l.among(l.firstWith(rt, a), a)
}

// firstWith is those among the first ones.
func (l *layout) firstWith(rt *routes, a string) []*group {
	if !rt.spreading() {
		return l.all[:l.base]
	}
	n := uint32(l.base)
	s := min(uint32(cmp.Or(rt.spreads[a], rt.spread)), n)
	out := make([]*group, s)
	for j := range s {
		out[j] = l.all[(hashOf(a)%n+j)%n]
	}
	return out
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
			case gr.g.load.heard(gr.number, line):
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
	for _, gr := range g.every() {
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

// here is what runs here, for the ledger.
func (g *groups) here() map[int]groupHere {
	out := map[int]groupHere{}
	for _, gr := range g.every() {
		gr.mu.Lock()
		if p := gr.here; p != nil && p.cmd.Process != nil {
			out[gr.number] = groupHere{leads: g.cluster == nil, pid: p.cmd.Process.Pid, journal: g.journalOf(gr.number)}
		}
		gr.mu.Unlock()
	}
	if c := g.cluster; c != nil {
		c.mu.Lock()
		defer c.mu.Unlock()
		for k := range out {
			h := out[k]
			h.leads = c.leads[k]
			out[k] = h
		}
	}
	return out
}

// waited notes how long a client waited for the answer of the groups `to`.
func (g *groups) waited(to []*group, began time.Time) {
	for _, gr := range to {
		g.load.waited(gr.number, time.Since(began))
	}
}

// handle passes a client's request on to its group; or to each, if it is for a stream
// and doesn't say which: then the answer is all of their messages.
func (g *groups) handle(_ any, stream grpc.ServerStream) error {
	began := time.Now()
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
	to := func(l *layout) []*group { return l.live() }
	var key *keyOf
	if fd, i := rt.keyField(m); fd != nil {
		req := dynamicpb.NewMessage(m.input)
		if err := proto.Unmarshal(in, req); err != nil {
			return status.Error(codes.InvalidArgument, err.Error())
		}
		a := ""
		by := rt.relatedOf(m)
		if by != nil {
			a = req.Get(by).String()
		}
		if rt.needsRelated(i) {
			if by == nil {
				return status.Errorf(codes.Unimplemented, "%s: its request has no field %s, which this server, with --spread, needs as well as %s to tell which group it is for", path, rt.related, fd.Name())
			} else if a == "" {
				return status.Errorf(codes.InvalidArgument, "%s: its request names no %s, which this server, with --spread, needs as well as %s to tell which group it is for", path, rt.related, fd.Name())
			}
		}
		key = &keyOf{I: i, Field: rt.keys[i].field, V: req.Get(fd).String(), A: a}
		to = func(l *layout) []*group { return []*group{l.ofKey(rt, i, key.V, a)} }
		first := to(g.at.Load())[0]
		g.named(rt, first, i, key.V)
		if by != nil {
			g.load.named(first.number, true, a)
		}
	} else if by := rt.relatedField(m); !m.streaming && !g.one() && by != nil {
		req := dynamicpb.NewMessage(m.input)
		if err := proto.Unmarshal(in, req); err != nil {
			return status.Error(codes.InvalidArgument, err.Error())
		}
		a := req.Get(by).String()
		to := g.at.Load().withData(rt, a)
		for _, gr := range to {
			g.load.named(gr.number, true, a)
		}
		defer g.waited(to, began)
		return g.everyGroup(stream, m, in, rt, a)
	} else if !m.streaming && !g.one() {
		return status.Errorf(codes.Unimplemented, "%s: its request has no field %s, so this server, which is split by it, can't tell which group it is for", path, rt.names())
	}
	if !m.streaming {
		defer func() { g.waited(to(g.at.Load()), began) }()
	}
	return g.pass(stream, m, in, key, to)
}

// pass has the groups `to` answer a request for m, whose message is in. key: whose it is, if it has a key.
func (g *groups) pass(stream grpc.ServerStream, m *method, in []byte, key *keyOf, to func(*layout) []*group) error {
	md, _ := metadata.FromIncomingContext(stream.Context())
	md = md.Copy()
	for k := range md {
		if strings.HasPrefix(k, ":") || strings.HasPrefix(k, "grpc-") || k == "content-type" || k == "user-agent" || k == "te" || k == epochMark || k == keyMark {
			delete(md, k)
		}
	}
	if key != nil {
		md.Set(keyMark, plainJSON(key))
	}
	if !m.streaming {
		g.busy.Add(1)
		defer g.busy.Add(-1)
	}
	for {
		l := g.at.Load()
		var stale *group // that was divided, which this server didn't know
		var err error
		if m.streaming {
			stale, err = g.passStream(stream, md, m, in, l, to(l))
		} else {
			stale, err = g.passOne(stream, md, m, in, l, to(l)[0])
		}
		if stale == nil || !g.newer(stream.Context(), stale, l.epoch(stale)) {
			return err
		}
	}
}

// toGroup is the context of a request to a group.
func (l *layout) toGroup(ctx context.Context, md metadata.MD, gr *group) context.Context {
	if md = md.Copy(); !gr.g.one() {
		md.Set(epochMark, strconv.Itoa(l.epoch(gr)))
	}
	return metadata.NewOutgoingContext(ctx, md)
}

// passOne is pass for one answer.
func (g *groups) passOne(stream grpc.ServerStream, md metadata.MD, m *method, in []byte, l *layout, to *group) (stale *group, err error) {
	ctx, cancel := context.WithCancel(l.toGroup(stream.Context(), md, to))
	defer cancel()
	for limit := time.Now().Add(holding); ; time.Sleep(5 * time.Millisecond) {
		var out []byte
		s, err := to.open(ctx, &grpc.StreamDesc{}, m.path)
		if err != nil {
			return nil, err
		}
		if err := s.SendMsg(&in); err != nil && err != io.EOF { // (EOF: RecvMsg says why)
			return nil, err
		}
		if err := s.RecvMsg(&out); err == nil {
			return nil, stream.SendMsg(&out)
		} else if isStale(s.Trailer()) {
			return to, err
		} else if len(s.Trailer().Get(notTaken)) == 0 || time.Now().After(limit) || ctx.Err() != nil {
			return nil, err
		} // (the copy asked just stopped leading, and did nothing)
	}
}

// passStream is pass for a stream of answers, those of all of `to`. It ends when one of them is divided.
func (g *groups) passStream(stream grpc.ServerStream, md metadata.MD, m *method, in []byte, l *layout, to []*group) (stale *group, err error) {
	ctx, cancel := context.WithCancel(stream.Context())
	defer cancel()
	var mu sync.Mutex // one message at a time
	ends := make(chan error, len(to))
	type taking struct {
		of    *group
		err   error
		stale bool
	}
	taken := make(chan taking, len(to))
	open := make(chan struct{})
	for _, gr := range to {
		go func() {
			from, err := gr.open(l.toGroup(ctx, md, gr), &grpc.StreamDesc{ServerStreams: true}, m.path)
			if err == nil {
				err = from.SendMsg(&in)
			}
			if err == nil {
				err = from.CloseSend()
			}
			if err == nil {
				var head metadata.MD
				if head, err = from.Header(); err == nil && head == nil { // (it ended at once)
					err = from.RecvMsg(new([]byte))
				}
			}
			taken <- taking{gr, err, err != nil && isStale(endOf(from))}
			select {
			case <-open:
			case <-ctx.Done():
				return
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
		t := <-taken
		if t.stale {
			return t.of, t.err
		}
		failed = t.err != nil || failed
	}
	if !failed {
		if err := stream.SendHeader(nil); err != nil {
			return nil, err
		}
	}
	close(open)
	for left, now := len(to), l; left > 0; {
		select {
		case err := <-ends:
			if left--; err != io.EOF {
				return nil, err // (the others' streams end with ctx)
			}
		case <-now.changed:
			now = g.at.Load()
			if slices.ContainsFunc(to, func(gr *group) bool { return now.epoch(gr) > l.epoch(gr) }) {
				mu.Lock() // (no message is on its way: a stream takes one at a time)
				defer mu.Unlock()
				return nil, status.Error(codes.Unavailable, "the group that answered was divided: ask again")
			}
		}
	}
	return nil, nil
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
		grpc.WithDefaultCallOptions(grpc.ForceCodec(rawCodec{}), grpc.MaxCallRecvMsgSize(innerBytes)),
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
		ModifyResponse: func(res *http.Response) error {
			if res.Header.Get(staleMark) != "" {
				return errStale
			}
			return nil
		},
		ErrorHandler: func(w http.ResponseWriter, r *http.Request, err error) {
			if stale, ok := r.Context().Value(staleKey{}).(*bool); ok && errors.Is(err, errStale) {
				*stale = true
				return
			}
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
	began := time.Now()
	r.Body = http.MaxBytesReader(w, r.Body, maxBody)
	if strings.HasPrefix(r.URL.Path, inGroups) {
		http.NotFound(w, r)
		return
	}
	r.Header.Del(epochMark)
	if all := g.live(); g.one() {
		if readable(r) {
			all[0].pages.ServeHTTP(w, r)
		} else {
			all[0].web.ServeHTTP(w, r)
			g.waited(all, began)
		}
		return
	}
	reads := r.Method == http.MethodGet || r.Method == http.MethodHead
	if reads && (readable(r) || strings.Contains(lastPart(r.URL.Path), ".")) { // (/admin/style.css)
		g.front(w, r)
		return
	}
	rt := g.routes.Load()
	var body []byte // (read here, and again by the group)
	if !reads {
		var err error
		if body, err = io.ReadAll(r.Body); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		r.Body = io.NopCloser(bytes.NewReader(body))
	}
	key, i, has := rt.posted(r, body, postedTo(r.URL.Path))
	a, hasA := "", false
	if rt.related != "" && !reads {
		a, hasA = requestValue(r, body, rt.related)
	}
	if !has && hasA {
		l := g.at.Load()
		to := l.withData(rt, a)
		for _, gr := range to {
			g.load.named(gr.number, true, a)
		}
		g.everyGroupHTTP(w, r, body, l, a, to)
		g.waited(to, began)
		return
	}
	field := rt.keys[0].field
	if !has {
		if _, f := rt.other(postedTo(r.URL.Path)); f != "" {
			field = f
		}
		http.Error(w, fmt.Sprintf("This server is split by %s: say which, as in %s?%s=...", rt.names(), r.URL.Path, field), http.StatusBadRequest)
		return
	}
	if rt.needsRelated(i) && a == "" {
		http.Error(w, fmt.Sprintf("This server is split by %s, with --spread: say %s as well, as in %s?%s=...&%s=...", rt.names(), rt.related, r.URL.Path, field, rt.related), http.StatusBadRequest)
		return
	}
	l := g.at.Load()
	to := l.ofKey(rt, i, key, a)
	if !reads {
		g.named(rt, to, i, key)
		if hasA {
			g.load.named(to.number, true, a)
		}
		defer func() { g.waited([]*group{to}, began) }()
	}
	for g.post(w, r, body, l, to) && g.newer(r.Context(), to, l.epoch(to)) {
		l = g.at.Load()
		to = l.ofKey(rt, i, key, a)
	}
}

// post has the group answer r, whose body is body, or, if that was divided, which l doesn't know, returns true: it
// did nothing.
func (g *groups) post(w http.ResponseWriter, r *http.Request, body []byte, l *layout, to *group) bool {
	stale := false
	req := r.Clone(context.WithValue(r.Context(), staleKey{}, &stale))
	if body != nil {
		req.Body = io.NopCloser(bytes.NewReader(body))
	}
	req.Header.Set(epochMark, strconv.Itoa(l.epoch(to)))
	to.web.ServeHTTP(w, req)
	return stale
}

// staleKey is of a request's context: a *bool, which is set if the group didn't take it, as post says.
type staleKey struct{}

// named notes the value v of key i in a request for the group to. (With several keys, by
// the field's name too: an account's may be an order's.)
func (g *groups) named(rt *routes, to *group, i int, v string) {
	if len(rt.keys) > 1 {
		v = rt.keys[i].field + "=" + v
	}
	g.load.named(to.number, false, v)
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
// the --related-by field, as everyGroup a gRPC request: it is
// answered once all have, with the first group's answer, or the first that
// failed.
func (g *groups) everyGroupHTTP(w http.ResponseWriter, r *http.Request, body []byte, l *layout, a string, to []*group) {
	g.busy.Add(1)
	defer g.busy.Add(-1)
	got := make([]*httptest.ResponseRecorder, len(to))
	var all sync.WaitGroup
	var give func(gr *group, l *layout, i int)
	give = func(gr *group, l *layout, i int) {
		res := httptest.NewRecorder()
		if g.post(res, r, body, l, gr) && g.newer(r.Context(), gr, l.epoch(gr)) {
			// (then it goes to each half)
			now := g.at.Load()
			for _, half := range now.among([]*group{gr}, a)[1:] {
				if !slices.Contains(l.among([]*group{gr}, a), half) {
					all.Go(func() { give(half, now, -1) })
				}
			}
			give(gr, now, i)
			return
		}
		if i >= 0 {
			got[i] = res
		}
	}
	for i, gr := range to {
		all.Go(func() { give(gr, l, i) })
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
	f.begins()
	res, body, err := f.sv.call("handle", req)
	for err != nil && f.stale != nil && g.newer(r.Context(), f.stale, f.at.epoch(f.stale)) {
		f.begins()
		res, body, err = f.sv.call("handle", req)
	}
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

func (f *front) begins() {
	f.at, f.has, f.gone, f.stale, f.moved = f.g.at.Load(), map[*group]*state{}, nil, nil, false
}

// config is what a group's server was started with: one's that is here, or
// else another server's, and then with the files of the release that it runs.
func (g *groups) config(program string, given []string) (map[string]any, error) {
	of := g.live()[0]
	here := g.cluster == nil
	for _, gr := range g.live() {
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
	if g.fronts, err = g.newFronts(root, n, sig, conf, g.routes.Load(), nil); err != nil {
		return err
	}
	g.shown.pages, _ = conf["release"].(string)
	g.shown.again = func(rt, was *routes) (func(), error) {
		conf, err := g.config(program, given)
		if err != nil {
			return nil, err
		}
		news, err := g.newFronts(root, n, sig, conf, rt, was)
		if err != nil {
			return nil, err
		}
		return func() {
			for range n {
				old := <-g.fronts // (once it has made its page)
				g.fronts <- <-news
				old.sv.stop()
			}
			g.shown.pages, _ = conf["release"].(string)
		}, nil
	}
	return nil
}

// newFronts are n such processes, started with a group's conf, for the keys of
// rt. They don't start if a form's events would go elsewhere than with was (nil:
// with nothing).
func (g *groups) newFronts(root string, n int, sig *signer, conf map[string]any, rt, was *routes) (chan *front, error) {
	// (as a group's, but that it runs nothing)
	for _, k := range []string{"keys", "releases", "resume", "feed"} {
		delete(conf, k)
	}
	conf["id"] = fmt.Sprintf("%x", time.Now().UnixNano())
	conf["journal"] = ""
	keys := rt.conf()
	every := []any{}
	for _, m := range rt.methods {
		if rt.relatedField(m) != nil {
			every = append(every, m.name+"_request")
		}
	}
	keys["broadcast"] = every
	if was != nil {
		keys["was"] = was.conf()
	}
	conf["split"] = keys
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
		of := f.at.live()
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
	case "ask_group": // (I\nVALUE of key I, or that and \nVALUE of the --related-by field)
		is := strings.SplitN(arg, "\n", 3)
		rt := f.g.routes.Load()
		i, err := strconv.Atoi(is[0])
		if err != nil || len(is) < 2 || i < 0 || i >= len(rt.keys) {
			return nil, errors.New("which group is asked?"), true
		}
		a := ""
		if len(is) > 2 {
			a = is[2]
		}
		if rt.needsRelated(i) && a == "" {
			return nil, fmt.Errorf("with --spread, a component is asked by %s as well as %s", rt.related, rt.keys[i].field), true
		}
		f.next = f.at.ofKey(rt, i, is[1], a)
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
		all.Go(func() { got[i], errs[i] = gr.state(names, asked, f.at.epoch(gr)) })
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
		if got[i].Epoch > f.at.epoch(gr) {
			f.stale = gr
			return errStale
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
	of := f.at.live()
	errs := make([]error, len(of))
	news := make([]*state, len(of))
	var all sync.WaitGroup
	for i, gr := range of {
		if has := f.has[gr]; has != nil {
			all.Go(func() {
				news[i], errs[i] = gr.state(slices.Collect(maps.Keys(has.Members)), slices.Collect(maps.Keys(has.Said)), f.at.epoch(gr))
			})
		}
	}
	all.Wait()
	for i, gr := range of {
		if news[i] != nil && news[i].Epoch > f.at.epoch(gr) {
			f.stale = gr
			return errStale
		}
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

// state asks the group for the relations names, and the components asked. epoch: the newest division of
// the group that it is to be after (a copy that follows may be behind).
func (gr *group) state(names, asked []string, epoch int) (*state, error) {
	want, err := json.Marshal([][]string{names, asked})
	if err != nil {
		return nil, err
	}
	for limit := time.Now().Add(holding); ; time.Sleep(5 * time.Millisecond) {
		text, err := gr.asked("state", string(want))
		if err != nil {
			return nil, err
		}
		s := &state{}
		if err := json.Unmarshal([]byte(text), s); err != nil {
			return nil, err
		}
		if s.Epoch >= epoch {
			gr.g.ran(s.Release)
			return s, nil
		}
		if time.Now().After(limit) {
			return nil, fmt.Errorf("%s: %w: it is behind", gr, errNotThere)
		}
	}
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
func answerFront(w http.ResponseWriter, r *http.Request, takes func() bool, mu *programLock, sv *serveRay, rs *readers, root, journal, release string, config map[string]any, c *copies) bool {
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
				s, err = stateOf(want[0], want[1], takes, mu, sv, rs, c)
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
func stateOf(names, asked []string, takes func() bool, mu *programLock, sv *serveRay, rs *readers, c *copies) (*state, error) {
	for _, ask := range asked {
		if !asks(ask) || strings.Contains(ask, "\n") {
			return nil, errors.New("only a component can be asked")
		}
	}
	names, asked = append([]string{}, names...), append([]string{}, asked...) // (not null, in JSON)
	if len(asked) == 0 && takes() {
		was, no := 0, false
		if c != nil {
			was, no = c.hasHad()
		}
		if _, body, at, done := rs.callAt("part", names, asked); done && !no {
			if c == nil {
				return partOf(names, asked, body, at)
			} else if is, no := c.hasHad(); !no && is == was {
				s, err := partOf(names, asked, body, at)
				if err == nil {
					s.Epoch = is
				}
				return s, err
			}
		} // (it is being divided)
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
	s, err := partOf(names, asked, body, at)
	if c != nil && err == nil {
		s.Epoch, _ = c.hasHad()
	}
	return s, err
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
