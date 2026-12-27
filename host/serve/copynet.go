// What the copies of a server (copies.go) say to each other: one port each,
// encrypted (TLS 1.3, both sides with a certificate that --copies_ca signed
// for the host of one of the copies), or in the clear between copies on one
// machine. A connection's first byte says what it is for.
//
// The servers of a cluster (cluster.go) use it too, with one port each: a
// connection for a group's copy, which is a process that listens at a Unix
// socket, comes to its server, which passes on what is said. There, both sides
// have the certificate that the secret of raisin-cluster makes (secretTLS).
package main

import (
	"bufio"
	"crypto/ed25519"
	"crypto/hkdf"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net"
	"os"
	"sync"
	"time"

	"github.com/hashicorp/raft"
)

const (
	forRaft  = 'R'
	forHello = 'H'
	forGRPC  = 'G' // a request that another copy passes on (forward.go)
	forWeb   = 'W' // ... for a page
	forStage = 'S' // files for a rollback (copyback.go)
	forBack  = 'B' // a request for one, passed on
	forJoin  = 'J' // a copy that lost its files (copysnap.go)
	forRead  = 'P' // how far the one that leads is (reads.go)
	// of a cluster's servers:
	forGroup   = 'K' // for the copy of a group; its number and what for follow
	forCluster = 'C' // a request about the servers (cluster.go)
	// ... and, for a group's copy, what a client's connection would be
	forClient  = 'g'
	forBrowser = 'w'
)

// hello is what a copy says of its log to one that has none.
type hello struct {
	Base  string `json:"base"`          // the hash of the journal that it began with
	Ready bool   `json:"ready"`         // it has a log
	Begun bool   `json:"begun"`         // the copies have begun: events may have been taken
	Has   uint64 `json:"has,omitempty"` // the last of the log's entries that its program has had
	// Last and Term are the last of the entries in its log, agreed on or not (of
	// copies of which one only keeps the journal: keeper.go)
	Last  uint64 `json:"last,omitempty"`
	Term  uint64 `json:"term,omitempty"`
	Keeps bool   `json:"keeps,omitempty"` // it only keeps the journal
	// Of a cluster's server (cluster.go), asked or asking:
	Cluster string `json:"cluster,omitempty"` // the cluster's id; "": it is in none yet
	Server  string `json:"server,omitempty"`  // its address
	Run     string `json:"run,omitempty"`     // unlike any other start's
	Leads   []int  `json:"leads,omitempty"`   // the groups whose leader it has
	Runs    []int  `json:"runs,omitempty"`    // those whose program it runs
}

type copyNet struct {
	name    string
	names   []string
	conf    *tls.Config // nil: in the clear
	l       net.Listener
	conns   map[byte]chan net.Conn // those accepted, by what they are for
	closed  chan struct{}
	once    sync.Once
	mu      sync.Mutex
	own     string // the hash of this copy's journal, while it has no log
	answers func(base string) hello
	joined  func(ask joinAsk, w io.Writer) error
	staging func(ask stageAsk, r io.Reader, w io.Writer)
	reading func(conn net.Conn) // answers questions on how far this copy is
	back    func(conn net.Conn) // answers a request for a rollback, and closes conn
	group   int                 // whose copy this is, of a cluster; or 0
	// of a cluster's server:
	greeted func(asked hello) hello       // answers a hello, in place of answers
	socket  func(k int, kind byte) string // where the copy of group k is that it has, or ""
	asked   func(conn net.Conn)           // answers forCluster
}

// newCopyNet listens at name. What isn't given (nil) isn't answered.
func newCopyNet(names []string, name, cert, key, ca string, answers func(base string) hello, joined func(joinAsk, io.Writer) error) (*copyNet, error) {
	n := &copyNet{name: name, names: names, conns: map[byte]chan net.Conn{forRaft: make(chan net.Conn), forGRPC: make(chan net.Conn), forWeb: make(chan net.Conn)}, closed: make(chan struct{}), answers: answers, joined: joined}
	if cert != "" || key != "" || ca != "" {
		pair, err := tls.LoadX509KeyPair(cert, key)
		if err != nil {
			return nil, fmt.Errorf("--copies_cert, --copies_key: %v", err)
		}
		pem, err := os.ReadFile(ca)
		if err != nil {
			return nil, fmt.Errorf("--copies_ca: %v", err)
		}
		pool := x509.NewCertPool()
		if !pool.AppendCertsFromPEM(pem) {
			return nil, fmt.Errorf("--copies_ca: %s: no certificate", ca)
		}
		n.conf = &tls.Config{
			MinVersion:   tls.VersionTLS13,
			Certificates: []tls.Certificate{pair},
			RootCAs:      pool,
			ClientCAs:    pool,
			ClientAuth:   tls.RequireAndVerifyClientCert,
			// (the authority may have signed others' too)
			VerifyConnection: func(s tls.ConnectionState) error {
				if len(s.PeerCertificates) == 0 {
					return errors.New("no certificate")
				}
				for _, a := range names {
					host, _, _ := net.SplitHostPort(a)
					if s.PeerCertificates[0].VerifyHostname(host) == nil {
						return nil
					}
				}
				return errors.New("the certificate is for none of the copies' hosts")
			},
		}
	}
	host, port, err := net.SplitHostPort(name)
	if err != nil {
		return nil, err
	}
	local := true
	for _, a := range names {
		h, _, _ := net.SplitHostPort(a)
		local = local && isLoopback(h)
	}
	if n.conf == nil && !local {
		return nil, errors.New("--copies on several machines need --copies_cert, --copies_key and --copies_ca (whoever could connect to a copy could write events)")
	}
	if !isLoopback(host) {
		host = "" // (the name may be another address's, outside)
	}
	n.l, err = net.Listen("tcp", net.JoinHostPort(host, port))
	if err != nil {
		return nil, err
	}
	go n.accept()
	return n, nil
}

// newServerNet listens at name, a cluster's server's address.
func newServerNet(name string, conf *tls.Config) (*copyNet, error) {
	host, port, err := net.SplitHostPort(name)
	if err != nil {
		return nil, err
	}
	if !isLoopback(host) {
		host = "" // (the name may be another address's, outside)
	}
	n := &copyNet{name: name, conf: conf, conns: map[byte]chan net.Conn{forRaft: make(chan net.Conn)}, closed: make(chan struct{})}
	n.l, err = net.Listen("tcp", net.JoinHostPort(host, port))
	return n, err // (accept is called once it can answer)
}

// newGroupNet is that of the copy of group k that the server named has: it is
// at a Unix socket, where only that server connects to it.
func newGroupNet(name, socket string, k int, conf *tls.Config, answers func(base string) hello, joined func(joinAsk, io.Writer) error) (*copyNet, error) {
	n := &copyNet{name: name, group: k, conf: conf, conns: map[byte]chan net.Conn{forRaft: make(chan net.Conn), forGRPC: make(chan net.Conn), forWeb: make(chan net.Conn)}, closed: make(chan struct{}), answers: answers, joined: joined}
	var err error
	if n.l, err = listen("unix:" + socket); err != nil {
		return nil, err
	}
	go n.accept()
	return n, nil
}

// secretTLS is how those talk that have the same key (raisin-cluster's): each shows
// the certificate that the key makes, and wants to see it.
func secretTLS(key []byte) (*tls.Config, error) {
	seed, err := hkdf.Key(sha256.New, key, nil, "raisin: the servers of a cluster", ed25519.SeedSize)
	if err != nil {
		return nil, err
	}
	own := ed25519.NewKeyFromSeed(seed)
	about := &x509.Certificate{SerialNumber: big.NewInt(1), NotBefore: time.Unix(0, 0), NotAfter: time.Unix(1<<33, 0)}
	cert, err := x509.CreateCertificate(nil, about, about, own.Public(), own)
	if err != nil {
		return nil, err
	}
	return &tls.Config{
		MinVersion:   tls.VersionTLS13,
		Certificates: []tls.Certificate{{Certificate: [][]byte{cert}, PrivateKey: own}},
		ClientAuth:   tls.RequireAnyClientCert,
		// (nobody signed it: that the other side has the key is what counts,
		// which TLS makes it prove)
		InsecureSkipVerify: true,
		VerifyConnection: func(s tls.ConnectionState) error {
			if len(s.PeerCertificates) == 1 {
				if its, ok := s.PeerCertificates[0].PublicKey.(ed25519.PublicKey); ok && its.Equal(own.Public()) {
					return nil
				}
			}
			return errOtherSecret
		},
	}, nil
}

var errOtherSecret = errors.New("its raisin-cluster file has another secret")

func isLoopback(host string) bool {
	ip := net.ParseIP(host)
	return host == "localhost" || (ip != nil && ip.IsLoopback())
}

func (n *copyNet) setBase(base string) {
	n.mu.Lock()
	n.own = base
	n.mu.Unlock()
}

func (n *copyNet) base() string {
	n.mu.Lock()
	defer n.mu.Unlock()
	return n.own
}

func (n *copyNet) accept() {
	for {
		conn, err := n.l.Accept()
		if err != nil {
			select {
			case <-n.closed:
				return
			case <-time.After(50 * time.Millisecond): // (too many files open)
				continue
			}
		}
		go n.serve(conn)
	}
}

// cutFile is for tests/copies.mjs: while there is such a file, this copy is cut
// off from the others.
var cutFile = os.Getenv("RAISINSERVE_CUT")

type cuttable struct{ net.Conn }

func (c cuttable) isCut() bool {
	_, err := os.Stat(cutFile)
	if err == nil {
		c.Close()
	}
	return err == nil
}

func (c cuttable) Read(p []byte) (int, error) {
	n, err := c.Conn.Read(p)
	if c.isCut() {
		return 0, net.ErrClosed
	}
	return n, err
}

func (c cuttable) Write(p []byte) (int, error) {
	if c.isCut() {
		return 0, net.ErrClosed
	}
	return c.Conn.Write(p)
}

func (n *copyNet) serve(conn net.Conn) {
	if cutFile != "" {
		conn = cuttable{conn}
	}
	if n.conf != nil && n.group == 0 {
		conn = tls.Server(conn, n.conf)
	}
	conn.SetDeadline(time.Now().Add(10 * time.Second))
	kind := make([]byte, 1)
	if _, err := io.ReadFull(conn, kind); err != nil { // (after the handshake)
		conn.Close()
		return
	}
	switch {
	case kind[0] == forGroup && n.socket == nil, kind[0] == forCluster && n.asked == nil, n.conns[kind[0]] == nil && (kind[0] == forGRPC || kind[0] == forWeb), kind[0] == forStage && n.staging == nil, kind[0] == forRead && n.reading == nil, kind[0] == forBack && n.back == nil, kind[0] == forJoin && n.joined == nil:
		conn.Close()
		return
	}
	switch kind[0] {
	case forRaft, forGRPC, forWeb:
		conn.SetDeadline(time.Time{})
		select {
		case n.conns[kind[0]] <- fromACopy{conn}:
		case <-n.closed:
			conn.Close()
		}
	case forHello:
		defer conn.Close()
		var asked hello
		line, err := bufio.NewReader(conn).ReadBytes('\n')
		if err != nil || json.Unmarshal(line, &asked) != nil {
			return
		}
		if n.greeted != nil {
			json.NewEncoder(conn).Encode(n.greeted(asked))
			return
		}
		json.NewEncoder(conn).Encode(n.answers(asked.Base))
	case forGroup:
		defer conn.Close()
		var to [3]byte
		if _, err := io.ReadFull(conn, to[:]); err != nil {
			return
		}
		path := n.socket(int(binary.BigEndian.Uint16(to[:2])), to[2])
		if path == "" {
			return
		}
		copyOf, err := net.DialTimeout("unix", path, time.Second)
		if err != nil {
			return
		}
		defer copyOf.Close()
		conn.SetDeadline(time.Time{})
		if to[2] != forClient && to[2] != forBrowser {
			if _, err := copyOf.Write(to[2:]); err != nil {
				return
			}
		}
		splice(conn, copyOf)
	case forCluster:
		defer conn.Close()
		n.asked(conn)
	case forStage:
		defer conn.Close()
		conn.SetDeadline(time.Time{})
		r := bufio.NewReader(slow{conn})
		var ask stageAsk
		line, err := r.ReadBytes('\n')
		if err != nil || json.Unmarshal(line, &ask) != nil {
			return
		}
		n.staging(ask, r, patient{conn})
	case forRead:
		defer conn.Close()
		conn.SetDeadline(time.Time{})
		n.reading(conn)
	case forBack:
		conn.SetDeadline(time.Time{})
		n.back(conn)
	case forJoin:
		defer conn.Close()
		var ask joinAsk
		line, err := bufio.NewReader(conn).ReadBytes('\n')
		if err != nil || json.Unmarshal(line, &ask) != nil {
			return
		}
		conn.SetDeadline(time.Time{})
		n.joined(ask, patient{conn})
	default:
		conn.Close()
	}
}

// splice passes on what either of the two says, until one ends.
func splice(a, b net.Conn) {
	ended := make(chan struct{}, 2)
	for _, way := range [][2]net.Conn{{a, b}, {b, a}} {
		go func() {
			io.Copy(way[1], way[0])
			ended <- struct{}{}
		}()
	}
	<-ended
}

// patient is a connection whose writes may take long together, but not each.
type patient struct{ net.Conn }

func (p patient) Write(data []byte) (int, error) {
	p.SetWriteDeadline(time.Now().Add(20 * time.Second))
	return p.Conn.Write(data)
}

func (n *copyNet) dial(name string, kind byte, timeout time.Duration) (net.Conn, error) {
	d := net.Dialer{Timeout: timeout}
	var conn net.Conn
	var err error
	if n.conf != nil {
		conf := n.conf.Clone()
		conf.ServerName, _, _ = net.SplitHostPort(name)
		conn, err = tls.DialWithDialer(&d, "tcp", name, conf)
	} else {
		conn, err = d.Dial("tcp", name)
	}
	if err != nil {
		return nil, err
	}
	if cutFile != "" {
		conn = cuttable{conn}
	}
	first := []byte{kind}
	if n.group > 0 {
		first = toGroup(n.group, kind)
	}
	if _, err := conn.Write(first); err != nil {
		conn.Close()
		return nil, err
	}
	return conn, nil
}

// toGroup is how a connection begins that is for the copy of group k that a
// server has.
func toGroup(k int, kind byte) []byte {
	return append(binary.BigEndian.AppendUint16([]byte{forGroup}, uint16(k)), kind)
}

// dialGroup connects to the copy of group k that the server named has.
func (n *copyNet) dialGroup(name string, k int, kind byte, timeout time.Duration) (net.Conn, error) {
	return (&copyNet{conf: n.conf, group: k}).dial(name, kind, timeout)
}

// askHello asks the copy named what it has. base: the hash of the journal of
// this one.
func (n *copyNet) askHello(name, base string) (hello, error) {
	return n.greet(name, hello{Base: base})
}

// greet asks for a hello, and gives this one's.
func (n *copyNet) greet(name string, own hello) (hello, error) {
	var h hello
	conn, err := n.dial(name, forHello, time.Second)
	if err != nil {
		return h, err
	}
	defer conn.Close()
	conn.SetDeadline(time.Now().Add(2 * time.Second))
	if err := json.NewEncoder(conn).Encode(own); err != nil {
		return h, err
	}
	return h, json.NewDecoder(conn).Decode(&h)
}

// fromACopy is a connection that another copy made.
type fromACopy struct{ net.Conn }

func (fromACopy) RemoteAddr() net.Addr { return copyAddr("another copy") }

// listener is the connections that are for `kind`.
func (n *copyNet) listener(kind byte) net.Listener { return raftLayer{n, kind, make(chan struct{})} }

// raftLayer is the connections that are Raft's (and the others: listener).
func (n *copyNet) raftLayer() raft.StreamLayer { return raftLayer{n: n, kind: forRaft} }

type raftLayer struct {
	n    *copyNet
	kind byte
	done chan struct{} // closed when a listener is (which happens once)
}

func (l raftLayer) Accept() (net.Conn, error) {
	select {
	case conn := <-l.n.conns[l.kind]:
		return conn, nil
	case <-l.n.closed:
		return nil, net.ErrClosed
	case <-l.done:
		return nil, net.ErrClosed
	}
}

func (l raftLayer) Close() error {
	if l.kind != forRaft {
		close(l.done)
		return nil
	}
	l.n.once.Do(func() {
		close(l.n.closed)
		l.n.l.Close()
	})
	return nil
}

func (l raftLayer) Addr() net.Addr { return copyAddr(l.n.name) }

func (l raftLayer) Dial(to raft.ServerAddress, timeout time.Duration) (net.Conn, error) {
	return l.n.dial(string(to), forRaft, timeout)
}

// copyAddr is a copy's address, as the others know it.
type copyAddr string

func (copyAddr) Network() string  { return "tcp" }
func (a copyAddr) String() string { return string(a) }
