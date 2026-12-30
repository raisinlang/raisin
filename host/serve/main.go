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
// this process what serve/host.ray can't do itself: the time and the keys
// (auth.go). The reactive program runs there too.
//
// Options:
//
//	--addr=HOST:PORT   where to listen (default localhost:8080)
//	--templates=DIR    where the HTML templates are (default: next to the program)
//	--journal=FILE     host/run.mjs's: the program's input is kept in FILE,
//	                   and replayed when it starts again (and the admin's
//	                   history of changes in FILE.history, and the calls
//	                   made to other servers in FILE.calls). Default: the
//	                   program's name + ".journal"; none: nothing is kept
//	                   (journal.go). One server at a time can use it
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
//	                   take (default 30s), and how long the server waits
//	                   for those there are when it is stopped (SIGTERM)
//	--rollback         with the program, or --journal=FILE: go back to the
//	                   program's last release, and end; a server that runs
//	                   does it itself, and goes on (rollback.go);
//	                   --rollback=check only says what it would do, and
//	                   --rollback=accept:LIST does it despite the problems of
//	                   that list (EXTENSIONS.md, "Rolling back"); so do its
//	                   other copies, and all servers that share its groups
//	--upgrade          with a program (and --journal=FILE, --templates,
//	                   --descriptor_set): have the server that runs on its journal go
//	                   on with that one, and end (host/upgrade.mjs;
//	                   EXTENSIONS.md, "Upgrading a server"), as do
//	                   its other copies, and all servers that share its groups;
//	                   --upgrade=check only says whether it could
//	--mode=play|releasable|safe  what a program has to meet that isn't the
//	                   last release (host/run.mjs's; EXTENSIONS.md, "Checking
//	                   a release"). play: nothing, and on the journal of a
//	                   real server it runs on a copy, FILE.play, that is made
//	                   anew with --fresh, and makes no calls to other servers,
//	                   but with --calls
//	--replay           have a changed program work out all events again,
//	                   instead of going on from the state of the last release
//	--backup=DIR       with the program, or --journal=FILE: back up the journal
//	                   and what is beside it to DIR, and end; a server may run
//	                   on it meanwhile. --backup=check:DIR: is that backup whole,
//	                   and does the program come to its saved state again?
//	--restore=DIR [--until=TIME|--until=NUMBER]  with the program, or
//	                   --journal=FILE: make the journal from the backup, and end
//	                   (journal/backup.ray; EXTENSIONS.md, "Backup and restore")
//	--release          serve the program though it is the release that was
//	                   rolled back
//	--backups_timeout=DURATION  how long the others wait for one that says
//	                   nothing before another leads (default 300ms)
//	--backups_log=N     how many events a copy may have missed and be given
//	                   them alone, not the whole journal (default 10000)
//	--backups_check=N   after how many events the copies compare what came
//	                   of them (default 1000; the same for each)
//	--addr=none        serve no HTTP (gRPC only)
//	--readers=N        N more processes answer pages, each on a core
//	                   (readers.go; EXTENSIONS.md, "Several cores")
//	--independent-by=FIELD  run the program once for each of --groups=N groups
//	                   of the values of FIELD (groups.go, keys.go; EXTENSIONS.md, "Groups").
//	                   Default, --groups=auto: one for each core, as far as the
//	                   memory goes, and at least 8 with --join
//	--join=HOST:PORT,...  share the groups with the servers that are there
//	                   already (cluster.go; EXTENSIONS.md, "Groups on several
//	                   servers"). The first server names itself, and makes
//	                   the file raisin-cluster beside the program (or
//	                   --cluster=FILE), with these addresses and the servers'
//	                   secret. A server that has that file needs no --join;
//	                   --join=none: it runs alone all the same
//	--address=HOST:PORT  where the others reach this server (default: found out)
//	--servers          with that file: say which servers there are, and end
//	--load             say how busy the server is, or the servers of that file, minute by
//	                   minute for a week, and end (load.go; EXTENSIONS.md, "How busy a server is")
//	--remove=HOST:PORT  with that file: have the others take over what that
//	                   server has, and end
//	--backups=N        how many of the servers back up each group: 0 to 4 (default 2;
//	                   EXTENSIONS.md, "Backups")
//	--replace-after=TIME|off  how long a server is away before others get the
//	                   copies that it had (default 5m; the same)
//	--balance=on|off|now  whether the servers move work to where there is room, by
//	                   themselves (default on), or with that file: make the night's change
//	                   now, and end (balance.go; EXTENSIONS.md, "Moving work by itself")
//	--divide=K[,VALUE]  with that file: make two groups of group K while they take events, and
//	                   end; VALUE, with --spread: only of what it has of that value of the related key
//	                   (divide.go; EXTENSIONS.md, "Dividing a group")
//	--failover[=HOST:PORT] [--accept-loss]  with that file: have the backups lead
//	                   for the servers that are away, and end (failover.go;
//	                   EXTENSIONS.md, "Failing over by hand")
//	--independent-by=check:FIELD  serve nothing: say what of the journal would have
//	                   been different, split
//	--group=K/N, --copies_socket=PATH, --copies_founds, --copies_keep
//	                   (the server that has --independent-by gives each group's)
//	--globalreassign, --recursion, --starlarkcompat
//	                   the compiler's
//	--optimize         compile the program with the type checker's hints:
//	                   faster, but bigger, and slower to compile (host/run.mjs)
package main

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"time"

	"google.golang.org/grpc"
	"google.golang.org/grpc/health"
	healthpb "google.golang.org/grpc/health/grpc_health_v1"
)

// runNode runs node on argv, and ends this process if it fails, as it did.
func runNode(argv []string) {
	cmd := exec.Command("node", argv...)
	cmd.Stdout, cmd.Stderr = os.Stdout, os.Stderr
	if err := cmd.Run(); err != nil {
		if e, ok := err.(*exec.ExitError); ok && e.ExitCode() > 0 {
			os.Exit(e.ExitCode())
		}
		fmt.Fprintln(os.Stderr, "raisinserve:", err)
		os.Exit(1)
	}
}

func main() {
	addr := "localhost:8080"
	templates, root, now := "", "", ""
	descriptorSet, grpcAddr := "", ""
	secret, journal := "", ""
	copiesTimeout := 300 * time.Millisecond
	copiesLog, copiesCheck := 10000, 1000
	rollback := "" // --rollback[=...]: go back to the last release, and end
	upgrade := ""  // --upgrade[=check]: have the server that runs go on with this program, and end
	mode, replay := "", false
	fresh, calls := false, false // of --mode=play
	given := []string{}          // the options, by name
	backup := []string{}         // --backup=..., --restore=... [--until=...]: do that, and end
	release := false             // run the program given, though it was rolled back
	proxy := false               // behind a reverse proxy: trust its X-Forwarded-* headers
	targets := map[string]string{}
	timeout := 30 * time.Second
	run := []any{}
	nReaders := 0
	group := ""
	copyName, copySocket, copyFounds, copyKeeps := "", "", false, false // of a cluster's group
	args := os.Args[1:]
	for _, a := range args {
		if name, _, _ := strings.Cut(a, "="); name == "--split" || name == "--affinity" {
			fmt.Fprintf(os.Stderr, "raisinserve: %s is now %s (EXTENSIONS.md, \"Groups\")\n", name, map[string]string{"--split": "--independent-by", "--affinity": "--related-by"}[name])
			os.Exit(2)
		} else if slices.Contains([]string{"--copies", "--copies_cert", "--copies_key", "--copies_ca"}, name) {
			fmt.Fprintf(os.Stderr, "raisinserve: there is no %s any more: --join=HOST:PORT has several servers keep copies (EXTENSIONS.md, \"Backups\")\n", name)
			os.Exit(2)
		}
	}
	alone := false // --join=none: not one of a cluster, though its program has the file for it
	for _, a := range args {
		if name, _, _ := strings.Cut(a, "="); a == "--join=none" {
			alone = true
		} else if slices.Contains([]string{"--independent-by", "--related-by", "--groups", "--join", "--cluster", "--address", "--servers", "--remove", "--failover", "--accept-loss", "--backups", "--replace-after", "--balance", "--load"}, name) {
			runGroups(args)
		} else if !strings.HasPrefix(a, "--") {
			break
		}
	}
	if !alone && inCluster(args) {
		runGroups(args)
	}
	for ; len(args) > 0 && strings.HasPrefix(args[0], "--"); args = args[1:] {
		a := args[0]
		name, _, _ := strings.Cut(a, "=")
		given = append(given, name)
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
		case strings.HasPrefix(a, "--copy="):
			copyName = strings.TrimPrefix(a, "--copy=")
		case strings.HasPrefix(a, "--backups_timeout="):
			d, err := time.ParseDuration(strings.TrimPrefix(a, "--backups_timeout="))
			if err == nil && d < 50*time.Millisecond {
				err = fmt.Errorf("--backups_timeout: want 50ms or more")
			}
			if err != nil {
				fmt.Fprintln(os.Stderr, "raisinserve:", err)
				os.Exit(2)
			}
			copiesTimeout = d
		case strings.HasPrefix(a, "--backups_log="), strings.HasPrefix(a, "--backups_check="):
			name, v, _ := strings.Cut(a, "=")
			n, err := strconv.Atoi(v)
			if err != nil || n < 1 {
				fmt.Fprintf(os.Stderr, "raisinserve: %s: want a number, 1 or more\n", name)
				os.Exit(2)
			}
			if name == "--backups_log" {
				copiesLog = n
			} else {
				copiesCheck = n
			}
		case a == "--proxy":
			proxy = true
		case strings.HasPrefix(a, "--secret="):
			secret = strings.TrimPrefix(a, "--secret=")
		case strings.HasPrefix(a, "--journal="):
			journal = strings.TrimPrefix(a, "--journal=")
		case a == "--rollback", strings.HasPrefix(a, "--rollback="):
			rollback = a
		case strings.HasPrefix(a, "--backup="), strings.HasPrefix(a, "--restore="), strings.HasPrefix(a, "--until="):
			backup = append(backup, a)
		case a == "--upgrade", a == "--upgrade=check":
			upgrade = a
		case a == "--mode=play", a == "--mode=releasable", a == "--mode=safe":
			mode = strings.TrimPrefix(a, "--mode=")
			run = append(run, a)
		case a == "--replay":
			replay = true
			run = append(run, a)
		case a == "--fresh":
			fresh = true
		case a == "--calls":
			calls = true
		case a == "--release":
			release = true
			run = append(run, a)
		case a == "--globalreassign", a == "--recursion", a == "--starlarkcompat", a == "--optimize":
			run = append(run, a)
		case strings.HasPrefix(a, "--readers="):
			n, err := strconv.Atoi(strings.TrimPrefix(a, "--readers="))
			if err != nil || n < 0 {
				fmt.Fprintln(os.Stderr, "raisinserve: --readers=N: want a number, 0 or more")
				os.Exit(2)
			}
			nReaders = n
		case a == "--join=none":
		case strings.HasPrefix(a, "--copies_socket="):
			copySocket = strings.TrimPrefix(a, "--copies_socket=")
		case a == "--copies_founds":
			copyFounds = true
		case a == "--copies_keep":
			copyKeeps = true
		case strings.HasPrefix(a, "--group="):
			group = strings.TrimPrefix(a, "--group=")
			if strings.Contains(group, "/") {
				run = append(run, "--keys="+group)
			}
		case strings.HasPrefix(a, "--group_of="): // (it began as half of that one: divide.go)
			_, n, _ := strings.Cut(group, "/")
			run[len(run)-1] = "--keys=" + strings.TrimPrefix(a, "--group_of=") + "/" + n
		default:
			fmt.Fprintln(os.Stderr, "raisinserve: unknown option", a)
			os.Exit(2)
		}
	}
	if root == "" {
		root = defaultRoot()
	}
	runMjs := filepath.Join(root, "host", "run.mjs")
	journalGiven := journal
	if ends := len(backup) > 0 || rollback != ""; len(args) == 1 {
		journal = journalOf(journal, args[0], mode == "play")
		if ends { // (the program only says which journal)
			args = nil
		}
	} else {
		journal = journalOf(journal, "", false)
	}
	if journal != "" {
		run = append(run, "--journal="+journal, "--savestate") // (a restart needn't replay it all)
	}
	if upgrade != "" {
		for _, name := range given {
			if !slices.Contains([]string{"--upgrade", "--journal", "--root", "--templates", "--descriptor_set", "--release", "--mode", "--replay"}, name) {
				fmt.Fprintf(os.Stderr, "raisinserve: %s can't change while the server runs: restart it for that (--upgrade takes --templates, --descriptor_set, --mode, --replay and --release)\n", name)
				os.Exit(2)
			}
		}
		if journal == "" || len(args) != 1 {
			fmt.Fprintln(os.Stderr, "raisinserve: --upgrade needs the new program, and a journal")
			os.Exit(2)
		}
		if templates == "" {
			templates = filepath.Dir(args[0])
		}
		ask, _ := json.Marshal(upgradeAsk{Program: args[0], Templates: templates, Descriptor: descriptorSet, Release: release, Dir: absolute("."), Mode: mode, Replay: replay, Check: upgrade == "--upgrade=check"})
		status, ok := askServer(journal, "--upgrade "+string(ask))
		if !ok {
			fmt.Fprintf(os.Stderr, "raisinserve: no server runs on %s: start it with the new program (of several copies, or servers: start it, and then ask for this)\n", journal)
			os.Exit(1)
		}
		os.Exit(status)
	}
	if len(backup) > 0 {
		argv := []string{runMjs}
		checks := strings.HasPrefix(backup[0], "--backup=check:")
		if journal != "" && !(checks && journalGiven == "") {
			argv = append(argv, "--journal="+journal)
		} else if !checks {
			fmt.Fprintln(os.Stderr, "raisinserve: --backup and --restore need the program, or --journal=FILE")
			os.Exit(2)
		}
		if rollback != "" {
			argv = append(argv, rollback)
		}
		runNode(slices.Concat(argv, backup, args)) // (which refuses the last two)
		return
	}
	if rollback != "" {
		if journal == "" {
			fmt.Fprintln(os.Stderr, "raisinserve: --rollback needs the program, or --journal=FILE")
			os.Exit(2)
		}
		_, err := os.Stat(journal + ".groups")
		if inGroups := err == nil; inGroups || rollback != "--rollback=check" {
			// (a server that runs does it, without a stop)
			if status, ok := askServer(journal, rollback); ok {
				os.Exit(status)
			}
			if inGroups {
				fmt.Fprintf(os.Stderr, "raisinserve: the events of %s are in groups, which are rolled back together, by their server: start it first\n", journal)
				os.Exit(1)
			}
		}
		argv := []string{runMjs, "--journal=" + journal, rollback}
		if _, err := os.Stat(journal + ".copies"); err == nil {
			if rollback != "--rollback=check" {
				fmt.Fprintf(os.Stderr, "raisinserve: %s is one copy of several, which are rolled back together, while they run: start them first\n", journal)
				os.Exit(1)
			}
			argv = append(argv, "--copy")
		}
		runNode(argv)
		return
	}
	if len(args) != 1 {
		fmt.Fprintln(os.Stderr, "usage: raisinserve [--addr=HOST:PORT|none] [--templates=DIR] [--journal=FILE|none] [--readers=N] [--independent-by=FIELD [--related-by=FIELD] [--groups=N|auto]] [--join=HOST:PORT,...|none] [--cluster=FILE] [--address=HOST:PORT] [--descriptor_set=FILE [--grpc=HOST:PORT] [--grpc_target=[SERVICE=]HOST:PORT]...] [--release] [--mode=play|releasable|safe] [--replay] [compiler options] <program.ray>")
		fmt.Fprintln(os.Stderr, "       raisinserve [--journal=FILE] --mode=play [--fresh] [--calls] ... <program.ray>")
		fmt.Fprintln(os.Stderr, "       raisinserve --rollback[=check|=accept:LIST] <program.ray>|--journal=FILE")
		fmt.Fprintln(os.Stderr, "       raisinserve [--journal=FILE] --upgrade[=check] [--templates=DIR] [--descriptor_set=FILE] [--mode=play|releasable|safe] [--replay] [--release] <program.ray>")
		fmt.Fprintln(os.Stderr, "       raisinserve --backup=DIR <program.ray>|--journal=FILE")
		fmt.Fprintln(os.Stderr, "       raisinserve --restore=DIR [--until=TIME|--until=NUMBER] <program.ray>|--journal=FILE")
		fmt.Fprintln(os.Stderr, "       raisinserve --backup=check:DIR")
		fmt.Fprintln(os.Stderr, "       raisinserve [--cluster=FILE] [--join=HOST:PORT,...] --servers|--load|--balance=now|--divide=K[,VALUE]|--failover[=HOST:PORT] [--accept-loss]|--remove=HOST:PORT [<program.ray>]")
		fmt.Fprintln(os.Stderr, "       raisinserve --load <program.ray>|--journal=FILE")
		os.Exit(2)
	}
	quiet := false // are calls to other systems off
	if mode == "play" && journal != "" {
		// (the journal of a real server isn't touched: host/play.mjs)
		argv := []string{runMjs, "--journal=" + journal, "--mode=play", "--play_on"}
		if fresh {
			argv = append(argv, "--fresh")
		}
		cmd := exec.Command("node", argv...)
		cmd.Stderr = os.Stderr
		out, err := cmd.Output()
		var on struct {
			Path string
			Copy bool
		}
		if err != nil || json.Unmarshal(out, &on) != nil {
			os.Exit(1)
		}
		run[slices.Index(run, any("--journal="+journal))] = "--journal=" + on.Path
		journal, quiet = on.Path, on.Copy && !calls
	} else if fresh || calls {
		fmt.Fprintln(os.Stderr, "raisinserve: --fresh and --calls are for --mode=play with a --journal")
		os.Exit(2)
	}
	if _, err := os.Stat(journal + ".groups"); journal != "" && err == nil {
		fmt.Fprintf(os.Stderr, "raisinserve: the events of %s are in groups: it needs the --independent-by that it was made with (--journal=none runs the program without them)\n", journal)
		os.Exit(1)
	}
	if journal != "" && group == "" {
		// (a group's is its server's)
		sayJournal(journalGiven, journal)
		if err := lockJournal(journal); err != nil {
			fmt.Fprintln(os.Stderr, "raisinserve:", err)
			os.Exit(1)
		}
	}
	if _, err := os.Stat(journal + ".change"); journal != "" && err == nil {
		// a change of the journal's files was cut short: it is finished before
		// anything reads them (system/files.ray)
		runNode([]string{runMjs, "--journal=" + journal, "--copy", "--finish"})
	}
	isCopy := copySocket != ""
	asCopy := func() (*copies, error) {
		sig, err := newSigner(secret)
		if err != nil {
			return nil, err
		}
		conf, err := secretTLS(sig.key)
		if err != nil {
			return nil, err
		}
		return newGroupCopies(copyName, copySocket, group, journal, copyFounds, copyKeeps, conf, copiesTimeout, copiesLog, copiesCheck)
	}
	if copyKeeps {
		c, err := asCopy()
		if err != nil {
			fmt.Fprintln(os.Stderr, "raisinserve:", err)
			os.Exit(1)
		}
		runKeeper(c)
	}
	program := args[0]
	if templates == "" {
		templates = filepath.Dir(program)
	}
	// The program is type checked first (node host/typecheck.mjs, with
	// the templates' forms and the descriptor set), and not served if it
	// has type errors; there is no way around it, as in host/run.mjs.
	// This checks it as written, for the errors to name it; run.mjs then
	// checks the program derived from it (serve.ray's start), which it
	// runs, with the same forms (cached: a second check is quick).
	run = append(run, "--forms="+templates)
	if err := typeCheck(root, program, templates, descriptorSet, os.Stderr); err != nil {
		fmt.Fprintln(os.Stderr, "raisinserve: not serving:", err)
		os.Exit(1)
	}

	if isCopy {
		run = append(run, "--copy")
	}
	// now(): seconds since 1970 (UTC; Unix time), the program's time (see
	// serve.ray's tick and EXTENSIONS.md, "Time")
	var several *copies                              // this is one of the copies of a cluster's group, or nil
	fixed, fixedErr := time.Parse(time.RFC3339, now) // (--now: the clock stands still, for tests)
	nowFn := func() float64 {
		if now != "" && fixedErr == nil {
			return float64(fixed.UnixNano()) / 1e9
		}
		t := float64(time.Now().UnixNano()) / 1e9
		if several != nil {
			t = max(t, several.latest) // (another copy's clock may be ahead)
		}
		return t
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
	if isCopy {
		if several, err = asCopy(); err == nil {
			err = several.lockDir()
		}
		if err != nil {
			fmt.Fprintln(os.Stderr, "raisinserve:", err)
			os.Exit(1)
		}
	}
	holds := withLock()
	if several != nil {
		holds = append(holds, several.lock)
	}
	sv, err := startServeRay(root, true, several != nil, holds, answers(nowFn, sig))
	if err != nil {
		fmt.Fprintln(os.Stderr, "raisinserve:", err)
		os.Exit(1)
	}
	sv.meter = &meter{}
	var pages *readers // (--readers), or nil
	// (the disk where the journal is: events are refused when it is nearly
	// full; the server that has the groups says so for them: room.go)
	var space *room
	if journal != "" {
		var said func(r *room, what string, was, is level)
		if group == "" {
			said = sayRoom
		}
		space = newRoom(journal, said)
	}
	var load *ledger // what a server that is alone notes of how it does (load.go), or nil
	if group != "" {
		go sv.meter.tells()
	} else if journal != "" && mode != "play" {
		load = newLedger(journal, space, sv.meter, func() map[int]groupHere {
			return map[int]groupHere{1: {leads: true, pid: os.Getpid(), journal: journal}}
		})
	}
	back := &rollbacks{runMjs: runMjs, journal: journal}
	die := func(err error) {
		fmt.Fprintln(os.Stderr, "raisinserve:", err)
		back.close()
		sv.stopProgram()
		sv.stop()
		os.Exit(1)
	}

	recording := journal != ""
	var mu programLock // the program takes one update at a time
	var g *grpcHost
	if grpcAddr != "" || len(targets) > 0 {
		if descriptorSet == "" {
			die(fmt.Errorf("--grpc and --grpc_target need --descriptor_set=FILE, for the services"))
		}
		g = &grpcHost{sv: sv, mu: &mu, room: space, load: load, waiting: map[string][]chan answer{}, whose: map[chan answer]*waits{}, turn: make(chan struct{}, 1), conns: map[string]*grpc.ClientConn{}, targets: targets, uncalled: quiet, timeout: timeout, grouped: group != "",
			health: health.NewServer(), told: map[string]bool{}, closing: make(chan struct{}), calling: context.Background(), stopCalling: func() {}}
		if journal != "" {
			if g.calls, err = readCalls(journal); err != nil {
				die(err)
			}
		}
		// (a server whose program has ended can answer nothing)
		sv.gone = g.health.Shutdown
		sv.early = g.answerEarly
	}
	if nReaders > 0 && addr != "none" {
		if pages, err = newReaders(root, nReaders, sv, &mu, answers(nowFn, sig)); err != nil {
			die(err)
		}
	}
	if isCopy {
		if several.quiet = func() bool { return true }; g != nil {
			g.copies, several.quiet = several, g.quiet
		}
		several.serve(&mu, sv, g, die)
		mu.mend = several.mend
		if err := several.open(); err != nil {
			die(err)
		}
		if g != nil {
			if g.calls, err = readCalls(journal); err != nil { // (another copy may have given it its journal)
				die(err)
			}
		}
	}
	sv.told = func(text string, lines int, more bool) {
		pages.said(text)
		if several != nil {
			several.told(text, lines, more)
		}
	}
	// prepare says what to run: the program given; or, recorded, the
	// journal's current release, as recorded, whatever the program is now.
	var config map[string]any
	var grpcPlan any
	prepare := func(recorded bool) error {
		config, grpcPlan, err = prepared(sv, g, runMjs, program, templates, descriptorSet, journal, run, recording, release && several == nil, recorded)
		if plan, ok := grpcPlan.(map[string]any); ok && addr == "none" {
			config["feed"] = plan["feed"] // (no pages: only what gRPC needs is followed)
		} else if ok && nReaders == 0 && several == nil && g != nil && len(g.served) > 0 {
			config["lazy"] = plan["feed"] // (only that, while no page is asked for)
		}
		if several != nil && err == nil {
			config["follows"] = true
		}
		if (pages != nil || several != nil) && err == nil {
			config["tells"] = true
		}
		if err == nil && grpcAddr != "" && len(g.served) == 0 && !recorded {
			err = fmt.Errorf("--grpc: the program serves no method of the descriptor set's services (it would define <Method>_response)")
		}
		return err
	}
	setGiven := func(p, t, d string) {
		program, templates, descriptorSet = p, t, d
		run = optionsOf(run, t, d)
	}
	var runs atomic.Value // (string) of a group: madeOf's, for the server that has it
	runs.Store("")
	// launch runs it (under the lock); first: not after a rollback
	launch := func(first bool) error {
		pages.starting()
		if several != nil {
			if err := several.scan(); err != nil {
				return err
			}
			if keys, divided := several.numbers(); keys != "" {
				config["keys"], config["divided"] = keys, divided
			}
		}
		if _, _, err := sv.call("start", config); err != nil {
			return err
		}
		pages.started(config)
		if group != "" {
			runs.Store(releaseOf(journal).Made)
			sayRelease(journal)
		}
		if g != nil {
			if err := g.setup(grpcPlan, first); err != nil {
				return err
			}
			g.tellHealth()
			if several == nil {
				g.after() // (calls startup makes)
			} else if several.leadsNow() { // (after a rollback)
				if _, _, err := sv.call("lead"); err != nil {
					return err
				}
				g.after()
			} else if err := g.follow(); err != nil {
				return err
			}
		}
		return nil
	}
	if err := prepare(false); err != nil {
		die(err)
	}
	if several != nil {
		relaunch := func() error {
			if err := launch(false); err != nil {
				return err
			}
			several.programIs(journal, config["feed"], run)
			return nil
		}
		several.reload = func(rollback bool, change func() error) error {
			sv.stopProgram()
			if err := change(); err != nil {
				return err
			}
			if g != nil && !rollback {
				if g.calls, err = readCalls(journal); err != nil {
					return err
				}
			}
			if currentRelease(journal, &struct{}{}) != "" { // (what the copies run)
				if err := prepare(true); err != nil {
					return err
				}
			}
			return relaunch()
		}
		// (what runs goes on being that)
		several.again = func() error {
			sv.stopProgram()
			several.counts(several.had, several.had%several.every == 0)
			if g != nil {
				if g.calls, err = readCalls(journal); err != nil {
					return err
				}
			}
			return relaunch()
		}
	}

	// Listen before starting the program: an address in use is found at once.
	var listener, grpcListener net.Listener
	if addr != "none" {
		// (or a Unix socket, for a reverse proxy on the same machine)
		if listener, err = listen(addr); err != nil {
			die(err)
		}
	}
	if grpcAddr != "" {
		if grpcListener, err = listen(grpcAddr); err != nil {
			die(err)
		}
	}
	if several != nil {
		several.net.back = back.answer
	}
	mu.Lock()
	err = launch(true)
	mu.Unlock()
	if err != nil {
		die(err)
	}
	if several != nil {
		several.programIs(journal, config["feed"], run)
		if readsClock(journal) {
			die(fmt.Errorf("--join: the program reads the clock when it starts, so the copies would differ: give it a source `time`"))
		}
		if err := several.start(); err != nil {
			die(err)
		}
	}
	if recording {
		// a rollback may be asked for while the program is served
		back.mu, back.stop, back.die, back.copies = &mu, sv.stopProgram, die, several
		back.relaunch = func() error {
			if err := prepare(true); err != nil {
				return err
			}
			return launch(false)
		}
		back.upgrade = func(ask upgradeAsk, out io.Writer) ([]string, func(), error) {
			// (by the names that its next start is likely to use: the program
			// compiled has them in it)
			program, templates, descriptorSet := program, templates, descriptorSet
			as := func(path *string, asked string) {
				if asked == "" {
					return
				}
				if !filepath.IsAbs(asked) && ask.Dir != absolute(".") {
					asked = filepath.Join(ask.Dir, asked)
				}
				if absolute(*path) != absolute(asked) {
					*path = asked
				}
			}
			as(&program, ask.Program)
			as(&templates, ask.Templates)
			as(&descriptorSet, ask.Descriptor)
			argv, err := upgradeArgs(root, runMjs, program, templates, descriptorSet, journal, run, g, addr == "none", ask, answers(nowFn, sig), out)
			return argv, func() { setGiven(program, templates, descriptorSet) }, err
		}
		back.named = func(ask *upgradeAsk) {
			for asked, own := range map[*string]string{&ask.Program: program, &ask.Templates: templates, &ask.Descriptor: descriptorSet} {
				at := *asked
				if at != "" && !filepath.IsAbs(at) {
					at = filepath.Join(ask.Dir, at)
				}
				if at != "" && absolute(at) == absolute(own) {
					*asked = ""
				}
			}
		}
		if group == "1" {
			// (the server that has this one is asked: groupupgrade.go)
		} else if err := back.listen(); err != nil {
			fmt.Fprintln(os.Stderr, "raisinserve: warning: --rollback will need the server stopped:", err)
		}
	}
	var prompt prompt
	// answer answers a request for a page. It returns false, having done
	// nothing, if another copy of the server is to; read: this one may, as it
	// is asked for a page only
	answer := func(w http.ResponseWriter, r *http.Request, read bool) bool {
		if group != "" && strings.HasPrefix(r.URL.Path, inGroups) {
			return answerFront(w, r, func() bool { return several == nil || read || several.takes() }, &mu, sv, pages, root, journal, runs.Load().(string), config, several)
		}
		r.Body = http.MaxBytesReader(w, r.Body, maxBody)
		req, err := pageRequest(r, now, proxy)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return true
		}
		var res any
		var body []byte
		done := false
		if readable(r) && (several == nil || read || several.takes()) {
			res, body, done = pages.call("handle", req)
		}
		if !done {
			mu.Lock()
			if several != nil && !read && !several.takes() {
				mu.Unlock()
				return false
			}
			if known, err := strconv.Atoi(r.Header.Get(epochMark)); err == nil && several != nil && !read && known < several.epoch() {
				mu.Unlock() // (what is in front of the groups is to know more first: divide.go)
				w.Header().Set(staleMark, "1")
				unavailable(w, errStale)
				return true
			}
			if !readable(r) && space.diskCritical() {
				mu.Unlock()
				w.Header().Set("Retry-After", "10")
				http.Error(w, errDiskFull.Error(), http.StatusServiceUnavailable)
				return true
			}
			res, body, err = sv.call("handle", req)
			if g != nil && err == nil && !read {
				g.after() // (a post may make calls, and answer requests)
			}
			mu.Unlock()
		}
		if err != nil && several != nil && !read && !several.leading.Load() {
			unavailable(w, errNotLeading)
			return true
		}
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return true
		}
		rd, _ := res.(map[string]any)
		if fmt.Sprint(rd["status"]) == "0" { // a question at the prompt
			job := fmt.Sprint(rd["headers"].(map[string]any)["ask"])
			said := prompt.ask(r.Context(), filepath.Join(root, "host", "ask.mjs"), job)
			if r.Context().Err() != nil {
				return true // (nobody waits for it)
			}
			mu.Lock()
			res, body, err = sv.call("answered", json.RawMessage(job), said)
			mu.Unlock()
			if err != nil {
				fmt.Fprintln(os.Stderr, err)
				http.Error(w, err.Error(), http.StatusInternalServerError)
				return true
			}
			rd, _ = res.(map[string]any)
		}
		writePage(w, rd, body)
		return true
	}
	handler := func(w http.ResponseWriter, r *http.Request) {
		if load != nil && !readable(r) {
			began := time.Now()
			defer func() { load.waited(1, time.Since(began)) }()
		}
		answer(w, r, false)
	}
	if several != nil {
		handler = several.webHandler(false, answer)
	}
	if outside := handler; group != "" {
		handler = func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == inGroups+"config" || r.URL.Path == inGroups+"site" { // (this copy's own)
				answer(w, r, true)
				return
			}
			outside(w, r)
		}
	}

	// time: a program with a source `time` and a variable `alarm` is sent
	// the time when an alarm is due (tick), checked every 10 ms
	go func() {
		for range time.Tick(10 * time.Millisecond) {
			if several != nil && !several.leadsNow() || space.diskCritical() {
				continue // (an alarm that is due waits for room)
			}
			mu.Lock()
			due, _, err := sv.call("tick")
			if err != nil {
				fmt.Fprintln(os.Stderr, err)
			}
			if g != nil && due == true {
				g.after() // (an alarm's update may make calls, and answer requests)
			}
			mu.Unlock()
		}
	}()

	largest := 4 << 20 // (grpc's own)
	if group != "" {
		largest = innerBytes
	}
	var gs *grpc.Server
	if grpcListener != nil {
		gs = grpc.NewServer(grpc.UnknownServiceHandler(g.handle), grpc.ForceServerCodec(rawCodec{}), grpc.MaxRecvMsgSize(largest))
		healthpb.RegisterHealthServer(gs, healthServer{g.health, g.closing})
	}
	var inner *grpc.Server
	var innerWeb *http.Server
	if several != nil {
		// what the other copies pass on
		if grpcListener != nil {
			inner = grpc.NewServer(grpc.UnknownServiceHandler(g.handle), grpc.ForceServerCodec(rawCodec{}), grpc.MaxRecvMsgSize(largest))
			go inner.Serve(several.net.listener(forGRPC))
		}
		innerWeb = &http.Server{Handler: several.webHandler(true, answer)}
		go innerWeb.Serve(several.net.listener(forWeb))
	}
	srv := &http.Server{
		Handler:           http.HandlerFunc(handler),
		ReadHeaderTimeout: 10 * time.Second, // (a client that never finishes its request holds nothing)
		ReadTimeout:       60 * time.Second,
		IdleTimeout:       120 * time.Second,
	}
	// SIGTERM: the requests taken are answered first (the pages go on while
	// gRPC's are: what a form sends may answer one). SIGINT (Ctrl-C), or a
	// second SIGTERM: at once, but not in the middle of an update.
	var stopping atomic.Bool
	signals := make(chan os.Signal, 2)
	signal.Notify(signals, os.Interrupt, syscall.SIGTERM)
	if group != "" {
		go func() {
			if several != nil {
				several.moves.orphaned()
			} else {
				io.Copy(io.Discard, os.Stdin)
			}
			signals <- syscall.SIGTERM // (the server that has this group is gone)
		}()
	}
	go func() {
		if <-signals == syscall.SIGTERM {
			stopping.Store(true)
			drained := make(chan struct{})
			go func() {
				limit := time.Now().Add(timeout)
				if several != nil {
					if g != nil {
						g.health.Shutdown() // (NOT_SERVING, from now on)
					}
					several.handOver(several.quiet, limit)
				}
				if g != nil {
					g.drain(gs, limit)
				}
				ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
				defer cancel()
				srv.Shutdown(ctx)
				if g != nil {
					g.idle(limit) // (calls that the last requests made)
				}
				if several != nil {
					several.farewell(inner, innerWeb)
				}
				close(drained)
			}()
			select {
			case <-drained:
			case <-signals:
			}
		}
		if several != nil {
			several.stop()
		}
		mu.lockAsIs()
		load.close()
		back.close()
		sv.stopProgram()
		pages.stop()
		sv.stop()
		os.Exit(0)
	}()
	// ended: a listener's server ended with err: as asked, or it failed
	ended := func(err error) {
		if stopping.Load() {
			select {} // (the process ends once the rest has: above)
		}
		die(err)
	}
	if grpcListener != nil {
		fmt.Fprintf(os.Stderr, "raisinserve: grpc://%s\n", grpcListener.Addr())
		if listener == nil {
			ended(gs.Serve(grpcListener))
		}
		go func() { ended(gs.Serve(grpcListener)) }()
	}
	if listener == nil {
		select {} // (--addr=none and no --grpc: just the calls)
	}
	fmt.Fprintf(os.Stderr, "raisinserve: http://%s/\n", listener.Addr())
	ended(srv.Serve(listener))
}

// madeOfThese says whether the journal's current release, if there is one, was
// made of the files given, which are as they were: so it is the program
// given, and host/run.mjs, which finds that out by compiling it, needn't be asked.
func madeOfThese(journal, program, templates, descriptorSet string) bool {
	var rec struct {
		Files, Reads [][]string
		Sources      struct{ Files [][]string }
		Site         struct{ Program, Templates, Descriptor string }
		Cwd          string
	}
	if currentRelease(journal, &rec) == "" {
		return true
	}
	if rec.Cwd != absolute(".") || rec.Site.Program != program || rec.Site.Templates != templates || rec.Site.Descriptor != descriptorSet {
		return false
	}
	for _, f := range slices.Concat(rec.Files, rec.Sources.Files) {
		if strings.HasSuffix(f[0], ".serve.ray") {
			continue // (made of the others)
		}
		data, err := os.ReadFile(f[0])
		if err != nil || fmt.Sprintf("%x", sha256.Sum256(data)) != f[1] {
			return false
		}
	}
	return true
}

// maxBody: the most that a request for a page may hold.
const maxBody = 1 << 20

// prepared is what serves the program: serve.ray's start()'s config, and
// grpc.ray's plan (if g, whose methods are set).
//
// What a rollback needs is recorded beside the journal, for each release of
// the program (host/run.mjs's --releases), if there is one (recording).
// After one, this program may be the release that was rolled back: the one
// that was gone back to is served then, from the files recorded, unless
// release says to serve this one; and so is what several copies run. recorded: so is the current release,
// whatever the program is.
func prepared(sv *serveRay, g *grpcHost, runMjs, program, templates, descriptorSet, journal string, run []any,
	recording, release, recorded bool) (map[string]any, any, error) {
	config := map[string]any{
		"id":      fmt.Sprintf("%x", time.Now().UnixNano()),
		"data":    templates,
		"journal": journal,
		"run":     append([]any{"node", runMjs}, run...),
		"options": slices.Clone(run),
	}
	for _, a := range run {
		if s, ok := a.(string); ok && strings.HasPrefix(s, "--keys=") {
			config["keys"] = strings.TrimPrefix(s, "--keys=")
		}
	}
	if recording {
		files := []any{}
		if descriptorSet != "" {
			files = append(files, descriptorSet)
		}
		config["releases"] = files
	}
	copied := slices.Contains(run, any("--copy")) // (then it runs what the copies agreed on)
	if recorded || recording && !release && (rolledBack(journal) || copied && !madeOfThese(journal, program, templates, descriptorSet)) {
		argv := []string{runMjs, "--which"}
		if recorded {
			argv = append(argv, "--journal="+journal, "--releases", "--resume")
			if copied {
				argv = append(argv, "--copy")
			}
		} else {
			config["program"], config["templates"] = program, templates
			res, _, err := sv.call("release_args", config)
			if err != nil {
				return nil, nil, err
			}
			for _, a := range append(slices.Clone(run), listOf(res)...) {
				argv = append(argv, fmt.Sprint(a))
			}
		}
		cmd := exec.Command("node", argv...)
		cmd.Stderr = os.Stderr
		out, err := cmd.Output()
		if err != nil {
			return nil, nil, fmt.Errorf("host/run.mjs --which: %v", err)
		}
		var site struct{ Program, Templates, Descriptor string }
		if len(out) > 0 {
			if err := json.Unmarshal(out, &site); err != nil {
				return nil, nil, fmt.Errorf("host/run.mjs --which: %v", err)
			}
		}
		if site.Program != "" {
			program, templates = site.Program, site.Templates
			if site.Descriptor != "" {
				descriptorSet = site.Descriptor
			}
			config["resume"] = true
			argv := []any{"node", runMjs, "--journal=" + journal, "--savestate"}
			if copied {
				argv = append(argv, "--copy")
			}
			config["run"] = argv
		} else if recorded {
			return nil, nil, fmt.Errorf("the current release was recorded without what it is served from")
		}
	}
	config["program"], config["templates"], config["descriptor"] = program, templates, descriptorSet
	config["extra"] = []any{}

	// gRPC: the methods of the descriptor set's services that the program
	// serves and calls (serve/grpc.ray's plan)
	var pd map[string]any
	if g != nil {
		files, err := readPool(descriptorSet)
		if err != nil {
			return nil, nil, err
		}
		ms := []any{}
		all := map[string]*method{}
		for _, m := range methods(files) {
			all[m.path] = m
			ms = append(ms, map[string]any{"name": m.name, "path": m.path, "service": m.service, "streaming": m.streaming, "client_streaming": m.clientStreaming})
		}
		plan, err := g.call("plan", program, ms, g.targets, templates)
		if err != nil {
			return nil, nil, err
		}
		pd, _ = plan.(map[string]any)
		if es := listOf(pd["errors"]); len(es) > 0 {
			texts := []string{}
			for _, e := range es {
				texts = append(texts, fmt.Sprint("grpc: ", e))
			}
			return nil, nil, fmt.Errorf("%s", strings.Join(texts, "\nraisinserve: "))
		}
		g.methodsMu.Lock()
		defer g.methodsMu.Unlock()
		g.byName, g.served = map[string]*method{}, map[string]*method{}
		for _, role := range []string{"served", "called"} {
			for _, m := range listOf(pd[role]) {
				md, _ := m.(map[string]any)
				ps, _ := md["path"].(string)
				g.byName[all[ps].name] = all[ps]
				if role == "served" {
					g.served[ps] = all[ps]
					all[ps].level, _ = md["effects"].(string)
					all[ps].now, _ = md["now"].(bool)
				}
			}
		}
		if x := listOf(pd["extra"]); x != nil {
			config["extra"] = x
		}
	}
	if recording && config["resume"] == nil {
		// what it is served from, and what it sends to other systems
		site, err := json.Marshal(map[string]string{"program": program, "templates": templates, "descriptor": descriptorSet})
		if err != nil {
			return nil, nil, err
		}
		argv := append(config["run"].([]any), "--release_site="+string(site))
		keys, _ := pd["sent_by"].(map[string]any)
		for _, m := range listOf(pd["served"]) {
			name := fmt.Sprint(m.(map[string]any)["name"])
			argv = append(argv, fmt.Sprintf("--publishes=%s_response:%v", name, keys[name]))
		}
		for _, m := range listOf(pd["called"]) {
			argv = append(argv, fmt.Sprintf("--publishes=%s_call", m.(map[string]any)["name"]))
		}
		config["run"] = argv
	}
	return config, any(pd), nil
}

// typeCheck checks the program as it is written; its errors go to out.
func typeCheck(root, program, templates, descriptorSet string, out io.Writer) error {
	argv := []string{filepath.Join(root, "host", "typecheck.mjs"), "--print", "--forms=" + templates}
	if descriptorSet != "" {
		argv = append(argv, "--descriptor_set="+descriptorSet)
	}
	cmd := exec.Command("node", append(argv, program)...)
	cmd.Stderr = out
	if err := cmd.Run(); err != nil {
		if _, ok := err.(*exec.ExitError); !ok {
			return fmt.Errorf("type check: %v", err)
		}
		return fmt.Errorf("the program has type errors")
	}
	return nil
}

func absolute(path string) string {
	if path == "" {
		return ""
	}
	if abs, err := filepath.Abs(path); err == nil {
		return abs
	}
	return path
}

// optionsOf is run, the options that the program is run with, for another one.
func optionsOf(run []any, templates, descriptorSet string) []any {
	options := []any{}
	for _, a := range run {
		s := fmt.Sprint(a)
		if s != "--release" && s != "--replay" && !strings.HasPrefix(s, "--forms=") && !strings.HasPrefix(s, "--descriptor_set=") {
			options = append(options, a)
		}
	}
	options = append(options, "--forms="+templates)
	if descriptorSet != "" {
		options = append(options, "--descriptor_set="+descriptorSet)
	}
	return options
}

// upgradeArgs checks a program that is to take the place of the one served,
// with a serve.ray of its own (the server's goes on answering), and is the
// arguments of host/run.mjs that have it do so (host/upgrade.mjs). run: the
// options that the server runs its program with; g: its gRPC, or nil.
func upgradeArgs(root, runMjs, program, templates, descriptorSet, journal string, run []any, g *grpcHost, pageless bool, asked upgradeAsk,
	ask func(q, arg string) (*string, error), out io.Writer) ([]string, error) {
	if err := typeCheck(root, program, templates, descriptorSet, out); err != nil {
		return nil, err
	}
	sv, err := startServeRay(root, false, false, nil, ask)
	if err != nil {
		return nil, err
	}
	defer sv.stop()
	var apart *grpcHost
	if g != nil {
		apart = &grpcHost{sv: sv, targets: g.targets}
	}
	options := optionsOf(run, templates, descriptorSet)
	if asked.Release {
		options = append(options, "--release")
	}
	if asked.Mode != "" {
		options = slices.DeleteFunc(options, func(a any) bool { return strings.HasPrefix(fmt.Sprint(a), "--mode=") })
		options = append(options, "--mode="+asked.Mode)
	}
	if asked.Replay {
		options = append(options, "--replay")
	}
	config, plan, err := prepared(sv, apart, runMjs, program, templates, descriptorSet, journal, options, true, true, false)
	if err != nil {
		return nil, err
	}
	if g != nil && len(g.served) > 0 && len(apart.served) == 0 {
		return nil, fmt.Errorf("the program serves no method of the descriptor set's services (it would define <Method>_response)")
	}
	if pd, ok := plan.(map[string]any); ok && pageless {
		config["feed"] = pd["feed"]
	}
	more, _, err := sv.call("release_args", config)
	if err != nil {
		return nil, err
	}
	argv := []string{runMjs, "--upgrade", "--live"}
	if asked.Check {
		argv[1] = "--upgrade=check"
	}
	for _, a := range append(config["run"].([]any)[2:], listOf(more)...) {
		argv = append(argv, fmt.Sprint(a))
	}
	return argv, nil
}

// rolledBack says whether the current release of the journal is one that a
// rollback began (host/release.mjs).
func rolledBack(journal string) bool {
	var rec struct{ RolledBack *struct{ ID string } }
	return currentRelease(journal, &rec) != "" && rec.RolledBack != nil
}

// defaultRoot is where raisin is: the directory of bin/, which this program is in.
func defaultRoot() string {
	exe, err := os.Executable()
	if err != nil {
		fmt.Fprintln(os.Stderr, "raisinserve:", err)
		os.Exit(2)
	}
	return filepath.Dir(filepath.Dir(exe))
}

// pageRequest is r, as serve.ray's handle takes it. now: the time, if it is
// given (--now); proxy: r's X-Forwarded-* headers are to be trusted.
func pageRequest(r *http.Request, now string, proxy bool) (map[string]any, error) {
	if err := r.ParseForm(); err != nil {
		return nil, err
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
			return nil, err
		}
		jsonBody = string(data)
	}
	cookies := map[string]any{}
	for _, c := range r.Cookies() {
		cookies[c.Name] = c.Value
	}
	return map[string]any{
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
	}, nil
}

// writePage answers with what serve.ray's handle returned: rd, its status and
// headers, and body.
func writePage(w http.ResponseWriter, rd map[string]any, body []byte) {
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
