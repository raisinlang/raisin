// Upgrading, and rolling back (grouprollback.go), a server that runs its program once for each group of keys
// (groups.go), or all servers of a cluster (cluster.go), beside which
// `raisinserve --journal=FILE --upgrade PROGRAM` is run (EXTENSIONS.md,
// "Upgrading a server"). The server that is asked asks each group, through
// the copy that leads it, wherever that is: first whether it could, and only
// if all can, to do it (rollback.go). A group's copies then go over at the same
// event; the groups, which know nothing of each other's events, one after
// another.
//
// And what a server shows of them: once all groups that are here run another
// release, its pages are made with that one's.
package main

import (
	"bufio"
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// persists is how long a group is asked again that has no leader, or another
// one than when it was asked.
const persists = 30 * time.Second

// answerUpgrade answers a request that askServer makes: the report, a NUL and
// the status.
func (g *groups) answerUpgrade(conn net.Conn) {
	defer conn.Close()
	in := bufio.NewReader(conn)
	line, err := in.ReadString('\n')
	if err != nil {
		return
	}
	out := deaf{conn}
	fmt.Fprintf(conn, "\x00%d\n", g.upgrade(strings.TrimSpace(line), in, out))
}

// upgrade has all groups go over to another program, as line says, and
// returns the status. in ends when whoever asked gives up.
func (g *groups) upgrade(line string, in io.Reader, out io.Writer) int {
	var up upgradeAsk
	text, ok := strings.CutPrefix(line, "--upgrade ")
	if ok {
		ok = json.Unmarshal([]byte(text), &up) == nil
	}
	back := line == "--rollback=check" || rollbackOption.MatchString(line)
	if !ok && !back {
		fmt.Fprintln(out, "raisinserve: the server doesn't know what is asked: is it of another version?")
		return 2
	}
	if !g.asked.TryLock() {
		fmt.Fprintln(out, "raisinserve: the program is being rolled back or upgraded already")
		return 1
	}
	defer g.asked.Unlock()
	gaveUp := make(chan struct{})
	go func() {
		io.Copy(io.Discard, in)
		close(gaveUp)
	}()
	if g.one() {
		return g.askOne(line, up, gaveUp, out)
	}
	if s := g.state(); s != nil && s.pending() != nil {
		fmt.Fprintf(out, "raisinserve: group %d is being divided: ask again once it is\n", s.pending().Of)
		return 1
	}
	if back {
		return g.rollback(line, gaveUp, out)
	}
	refuse := func(why string) int {
		fmt.Fprintf(out, "%s\nNot upgraded: all groups go on as before.\n", strings.TrimSpace(why))
		return 1
	}
	if up.Descriptor != "" {
		at := up.Descriptor
		if !filepath.IsAbs(at) {
			at = filepath.Join(up.Dir, at)
		}
		was := g.routes.Load()
		now, err := routesOf(was.split, at)
		if err == nil {
			err = moved(was, now)
		}
		if err != nil {
			return refuse("raisinserve: " + err.Error())
		}
	}
	g.sayAway(out)
	if g.cluster != nil {
		var err error
		if up, err = g.keyed(up); err != nil {
			return refuse("raisinserve: " + err.Error())
		}
	}
	check := up
	check.Check = true
	said := g.askAll(g.numbers(), toAll(check), gaveUp)
	if bad := said.failed(); len(bad) > 0 {
		return refuse(said.only(bad).together(len(g.live())))
	}
	select {
	case <-gaveUp:
		return 1
	default:
	}
	if up.Check {
		fmt.Fprint(out, said.together(len(g.live())))
		return 0
	}
	said = g.askAll(g.numbers(), toAll(up), nil) // (from here on, all or as many as can)
	fmt.Fprint(out, said.together(len(g.live())))
	if bad := said.failed(); len(bad) > 0 {
		done := slices.DeleteFunc(said.all(), func(k int) bool { return slices.Contains(bad, k) })
		if len(done) == 0 {
			fmt.Fprintln(out, "Not upgraded: no group has gone over.")
		} else {
			fmt.Fprintf(out, "Only %s run the new version: ask for the upgrade again, and the others will go over too.\n", numbered(done))
		}
		return 1
	}
	return 0
}

// askOne has the only group do what line says: an upgrade, up, or a rollback.
func (g *groups) askOne(line string, up upgradeAsk, gaveUp chan struct{}, out io.Writer) int {
	refuse := func(err error, what string) int {
		fmt.Fprintf(out, "raisinserve: %v\nNot %s: the servers go on as before.\n", err, what)
		return 1
	}
	g.sayAway(out)
	if strings.HasPrefix(line, "--upgrade ") {
		up, err := g.keyed(up)
		if err != nil {
			return refuse(err, "upgraded")
		}
		line = toAll(up)(1)
	} else {
		// (it is told which release is to go: it may be asked again)
		r := g.live()[0].askBack(askRelease, gaveUp)
		var is releaseNote
		if r.status != 0 {
			return refuse(errors.New(strings.TrimPrefix(strings.TrimSpace(r.text), "raisinserve: ")), "rolled back")
		} else if err := json.Unmarshal([]byte(r.text), &is); err != nil {
			return refuse(err, "rolled back")
		}
		text, _ := json.Marshal(rollbackAsk{Option: line, Of: is.Number})
		line = "--rollback " + string(text)
	}
	r := g.live()[0].askBack(line, gaveUp)
	fmt.Fprint(out, r.text)
	return r.status
}

// sayAway names the servers that aren't there.
func (g *groups) sayAway(out io.Writer) {
	if g.cluster == nil {
		return
	}
	s, _ := g.cluster.now()
	alive := g.cluster.alive()
	for _, m := range s.Servers {
		if !alive[m.Address] {
			fmt.Fprintf(out, "%s is away: its copies follow when it is back.\n", m.Address)
		}
	}
}

// keyed is up as a server is asked for it that may be another: with the key of
// the program that this one has. A group's copy here works it out.
func (g *groups) keyed(up upgradeAsk) (upgradeAsk, error) {
	for _, gr := range g.live() {
		g.cluster.mu.Lock()
		runs := g.cluster.runs[gr.number]
		g.cluster.mu.Unlock()
		if !runs {
			continue
		}
		text, err := json.Marshal(up)
		if err != nil {
			return up, err
		}
		conn, err := net.Dial("unix", g.socket(gr.number, forBack))
		if err != nil {
			continue
		}
		defer conn.Close()
		if _, err := conn.Write([]byte{forBack}); err != nil {
			continue
		}
		var out bytes.Buffer
		status, ok := askOn(conn, "--key "+string(text), &out)
		if !ok {
			continue
		}
		if status != 0 {
			return up, errors.New(strings.TrimPrefix(strings.TrimSpace(out.String()), "raisinserve: "))
		}
		line := strings.TrimPrefix(strings.TrimSpace(out.String()), "--upgrade ")
		err = json.Unmarshal([]byte(line), &up)
		return up, err
	}
	return up, errors.New("the program doesn't run on this server, which only keeps the journal, or nothing: ask beside another one (--servers says what each does)")
}

// reports is what each group said.
type reports map[int]*report

type report struct {
	text   string
	status int
}

func (r reports) all() []int {
	var ks []int
	for k := range r {
		ks = append(ks, k)
	}
	slices.Sort(ks)
	return ks
}

func (r reports) failed() []int {
	return slices.DeleteFunc(r.all(), func(k int) bool { return r[k].status == 0 })
}

func (r reports) only(ks []int) reports {
	out := reports{}
	for _, k := range ks {
		out[k] = r[k]
	}
	return out
}

var (
	afterTime = regexp.MustCompile(`, after [0-9.]+ s\.`)
	pausedFor = regexp.MustCompile(`it was paused for ([0-9.]+) s\.`)
)

// together is the lines of all, each once, with the groups that said it unless
// all of `of` groups did.
func (r reports) together(of int) string {
	var lines []string
	by := map[string][]int{}
	longest := -1.0
	for _, k := range r.all() {
		for _, line := range strings.Split(strings.TrimSpace(r[k].text), "\n") {
			if m := pausedFor.FindStringSubmatch(line); m != nil {
				s, _ := strconv.ParseFloat(m[1], 64)
				longest = max(longest, s)
				continue
			}
			line = afterTime.ReplaceAllString(line, ".")
			if line == "" || slices.Contains(by[line], k) {
				continue
			}
			if by[line] == nil {
				lines = append(lines, line)
			}
			by[line] = append(by[line], k)
		}
	}
	var out strings.Builder
	for _, line := range lines {
		if len(by[line]) < of {
			fmt.Fprintf(&out, "%s: ", numbered(by[line]))
		}
		fmt.Fprintln(&out, line)
	}
	if longest >= 0 {
		fmt.Fprintf(&out, "No group was paused for longer than %.1f s.\n", longest)
	}
	return out.String()
}

func numbered(ks []int) string {
	if len(ks) == 1 {
		return fmt.Sprintf("group %d", ks[0])
	}
	var texts []string
	for _, k := range ks {
		texts = append(texts, strconv.Itoa(k))
	}
	return "groups " + strings.Join(texts, ", ")
}

// askAll makes a request to the groups ks. Those that one server leads take
// turns, so that it has cores left for what it serves.
// line: what each is asked.
func (g *groups) askAll(ks []int, line func(k int) string, gaveUp chan struct{}) reports {
	out := reports{}
	var mu sync.Mutex
	turns := map[string]*sync.Mutex{}
	turn := func(server string) *sync.Mutex {
		mu.Lock()
		defer mu.Unlock()
		if turns[server] == nil {
			turns[server] = &sync.Mutex{}
		}
		return turns[server]
	}
	var all sync.WaitGroup
	for _, k := range ks {
		gr := g.every()[k-1]
		all.Go(func() {
			at := ""
			if g.cluster != nil {
				at = g.cluster.target(gr.number, false)
			}
			own := turn(at)
			own.Lock()
			defer own.Unlock()
			r := gr.askBack(line(gr.number), gaveUp)
			mu.Lock()
			defer mu.Unlock()
			out[gr.number] = r
		})
	}
	all.Wait()
	return out
}

// toAll is an upgrade, as every group is asked for it.
func toAll(up upgradeAsk) func(int) string {
	text, _ := json.Marshal(up)
	return func(int) string { return "--upgrade " + string(text) }
}

func (g *groups) numbers() []int {
	var ks []int
	for _, gr := range g.live() {
		ks = append(ks, gr.number)
	}
	return ks
}

// askBack makes the request to the group's copy that leads. It is made again
// if nothing came of it, or nobody said what did: a group that has gone
// over, or back, already says so.
func (gr *group) askBack(line string, gaveUp chan struct{}) *report {
	last := fmt.Sprintf("raisinserve: no server that has %s can be reached\n", gr)
	for limit := time.Now().Add(persists); ; {
		var out bytes.Buffer
		conn, err := gr.dialBack()
		if err == nil {
			asked := make(chan struct{})
			go func() {
				select {
				case <-gaveUp:
					conn.Close()
				case <-asked:
				}
			}()
			status, ok := askOn(conn, line, &out)
			close(asked)
			conn.Close()
			if ok && status != notNow {
				return &report{out.String(), status}
			}
			if ok {
				last = out.String()
			}
		}
		select {
		case <-gaveUp:
			return &report{last, 1}
		case <-gr.g.closing:
			return &report{"raisinserve: the server is stopping\n", 1}
		case <-time.After(200 * time.Millisecond):
		}
		if time.Now().After(limit) {
			return &report{last, 1}
		}
	}
}

// dialBack connects to where the group takes such requests.
func (gr *group) dialBack() (net.Conn, error) {
	c := gr.g.cluster
	if c == nil {
		path, err := os.ReadFile(serverFile(gr.g.journalOf(gr.number)))
		if err != nil {
			return nil, err
		}
		return net.Dial("unix", strings.TrimSpace(string(path)))
	}
	switch to := c.target(gr.number, false); to {
	case "":
		return nil, errNotThere
	case c.name:
		conn, err := net.Dial("unix", gr.g.socket(gr.number, forBack))
		if err == nil {
			_, err = conn.Write([]byte{forBack})
		}
		return conn, err
	default:
		return c.dial(to, gr.number, forBack)
	}
}

// ---- the pages

// runsRelease begins the line in which a group's copy says to the server that
// started it which release it runs (or keeps the journal of).
const runsRelease = "raisinserve: runs release "

func sayRelease(journal string) {
	n, _ := strconv.Atoi(currentRelease(journal, &struct{}{}))
	if id := madeOf(journal, n); id != "" {
		fmt.Fprintln(os.Stderr, runsRelease+id)
	}
}

// madeOf tells the journal's release n from others by what it was made
// of, as host/recording.mjs's contentsKey does, since the program of each group
// is another one (--keys). "": there is none.
func madeOf(journal string, n int) string {
	var rec struct {
		Sources struct{ Files [][]string }
		Files   [][]string
		Args    []string
	}
	data, err := os.ReadFile(filepath.Join(journal+".releases", strconv.Itoa(n), "release.json"))
	if err != nil || json.Unmarshal(data, &rec) != nil {
		return ""
	}
	keys := func(files [][]string) []string {
		var out []string
		for _, f := range files {
			out = append(out, f[len(f)-1])
		}
		slices.Sort(out)
		return out
	}
	args := slices.DeleteFunc(rec.Args, func(a string) bool { return strings.HasPrefix(a, "%keys=") })
	data, _ = json.Marshal([][]string{keys(rec.Sources.Files), keys(rec.Files), args})
	return fmt.Sprintf("%x", sha256.Sum256(data))
}

// shown says which release the server shows.
type shown struct {
	id    string       // whose methods and pages it has
	pages string       // whose pages: another, if that was as far as it got
	far   atomic.Value // (string) what a group ran that was asked last, for a server that has no copy of any
	// makes ready the pages of the one that runs, for these keys (newFronts), and
	// returns what puts them in place, and says so in pages; nil: there are none
	again   func(rt, was *routes) (func(), error)
	changed chan struct{}
}

// runs notes that the group's copy here runs another release; "": none.
func (g *groups) runs(gr *group, id string) {
	gr.mu.Lock()
	gr.runs = id
	gr.mu.Unlock()
	g.showAgain()
}

// ran notes which release a group ran that was asked for a page, wherever.
func (g *groups) ran(id string) {
	if was, _ := g.shown.far.Swap(id).(string); was != id {
		g.showAgain()
	}
}

func (g *groups) showAgain() {
	select {
	case g.shown.changed <- struct{}{}:
	default:
	}
}

// running is the release of all copies that are here, or "". (Without any: that
// of another server's.)
func (g *groups) running() string {
	id := ""
	for _, gr := range g.live() {
		gr.mu.Lock()
		its := gr.runs
		gr.mu.Unlock()
		if its != "" && id != "" && its != id {
			return ""
		}
		if its != "" {
			id = its
		}
	}
	if id == "" {
		id, _ = g.shown.far.Load().(string)
	}
	return id
}

// show has gRPC's methods and the pages be those of the release that runs. It
// says whether they are.
func (g *groups) show() bool {
	g.routing.Lock()
	defer g.routing.Unlock()
	id := g.running()
	if id == "" || id == g.shown.id {
		return true // (or: some groups have yet to go over)
	}
	bad := func(err error) bool {
		select {
		case <-g.closing:
		default:
			say("showing the new version: %v", err)
		}
		return false
	}
	for _, gr := range g.live() {
		gr.mu.Lock()
		has := gr.runs != ""
		gr.mu.Unlock()
		if !has {
			continue
		}
		conf := map[string]any{}
		if err := releaseServed(g.root, g.journalOf(gr.number), conf); err != nil {
			return bad(err)
		}
		if at, _ := conf["descriptor"].(string); at != "" {
			rt, err := routesOf(g.routes.Load().split, at)
			if err != nil {
				return bad(err)
			}
			g.routes.Store(rt)
		}
		break
	}
	if g.shown.again != nil && g.shown.pages != id {
		show, err := g.shown.again(g.routes.Load(), nil)
		if err != nil {
			return bad(err)
		}
		show()
		if g.shown.pages != id {
			return false // (the group that was asked has yet to go over, or this server's have)
		}
	}
	g.shown.id = id
	return true
}

// shows does so each time that it is another.
func (g *groups) shows() {
	for {
		select {
		case <-g.closing:
			return
		case <-g.shown.changed:
		}
		for !g.show() {
			select {
			case <-g.closing:
				return
			case <-time.After(time.Second):
			}
		}
	}
}

// site is what a release is served from, for the server in front of the groups.
type site struct {
	Release                        string            // madeOf's
	Program, Templates, Descriptor string            // names of files
	Files                          map[string][]byte // by their names
}

// siteOf is that of the journal's current release.
func siteOf(root, journal string) (*site, error) {
	conf := map[string]any{}
	if err := releaseServed(root, journal, conf); err != nil {
		return nil, err
	}
	s := &site{Release: releaseOf(journal).Made, Files: map[string][]byte{}}
	top := filepath.Join(journal+".releases", currentRelease(journal, &struct{}{}))
	for key, to := range map[string]*string{"program": &s.Program, "templates": &s.Templates, "descriptor": &s.Descriptor} {
		at, _ := conf[key].(string)
		if at == "" {
			continue
		}
		var err error
		if *to, err = filepath.Rel(top, at); err != nil || !filepath.IsLocal(*to) {
			return nil, fmt.Errorf("%s isn't in %s", at, top)
		}
	}
	err := filepath.WalkDir(filepath.Join(top, "site"), func(p string, d fs.DirEntry, err error) error {
		if err != nil || !d.Type().IsRegular() {
			return err
		}
		rel, _ := filepath.Rel(top, p)
		s.Files[rel], err = os.ReadFile(p)
		return err
	})
	return s, err
}

// siteFrom gets that of a group, which another server may run, and puts in conf
// where it is now.
func (g *groups) siteFrom(of *group, conf map[string]any) error {
	text, err := of.asked("site", "")
	if err != nil {
		return err
	}
	s := &site{}
	if err := json.Unmarshal([]byte(text), s); err != nil {
		return err
	}
	at := filepath.Join(g.dir, "site-"+s.Release)
	for name, data := range s.Files {
		if !filepath.IsLocal(name) {
			return fmt.Errorf("another server sent a file %q", name)
		}
		if err := os.MkdirAll(filepath.Dir(filepath.Join(at, name)), 0o700); err != nil {
			return err
		}
		if err := os.WriteFile(filepath.Join(at, name), data, 0o600); err != nil {
			return err
		}
	}
	conf["release"], conf["program"], conf["templates"] = s.Release, filepath.Join(at, s.Program), filepath.Join(at, s.Templates)
	return nil
}

// releaseServed puts in conf what the journal's current release is served from.
func releaseServed(root, journal string, conf map[string]any) error {
	cmd := exec.Command("node", filepath.Join(root, "host", "run.mjs"), "--which", "--journal="+journal, "--releases", "--resume", "--copy")
	cmd.Stderr = os.Stderr
	out, err := cmd.Output()
	if err != nil {
		return err
	}
	var site struct{ Program, Templates, Descriptor string }
	if err := json.Unmarshal(out, &site); err != nil {
		return err
	}
	if site.Program != "" {
		conf["program"], conf["templates"], conf["descriptor"] = site.Program, site.Templates, site.Descriptor
	}
	return nil
}
