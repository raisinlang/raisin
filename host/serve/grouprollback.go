// Rolling back all groups (EXTENSIONS.md, "Rolling back"), as they are upgraded
// (groupupgrade.go): each is asked first what it would come to, and if one
// can't, none is rolled back.
//
// A rollback that is asked for twice undoes itself, so each group is told
// which release is to go. If some have gone back and others not, or only some
// have been upgraded, a rollback brings all to the same one: groupsBack.
package main

import (
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"regexp"
	"slices"
	"strings"
)

// groupsBack says which groups have to be rolled back, of which `are` tells
// what runs, for all to run one release, the one before.
func groupsBack(are map[int]releaseNote) ([]int, error) {
	ks := slices.Sorted(maps.Keys(are))
	last := ks[0] // the one that changed last
	mixed := false
	for _, k := range ks {
		if are[k].Date > are[last].Date {
			last = k
		}
		mixed = mixed || are[k].Made != are[ks[0]].Made
	}
	to := are[last].Before
	if mixed && are[last].RolledBack {
		to = are[last].Made // (a rollback that the others lack)
	}
	if to == "" {
		return nil, errors.New("the release that runs is the first one kept: there is none to go back to")
	}
	var out, not []int
	for _, k := range ks {
		switch {
		case mixed && are[k].Made == to:
		case are[k].Before == to:
			out = append(out, k)
		default:
			not = append(not, k)
		}
	}
	if len(not) > 0 {
		return nil, fmt.Errorf("the last release of %s isn't the one that the others had: --upgrade can bring that one back", numbered(not))
	}
	return out, nil
}

// rollback answers option, and returns the status.
func (g *groups) rollback(option string, gaveUp chan struct{}, out io.Writer) int {
	refuse := func(why string) int {
		fmt.Fprintf(out, "%s\nNothing was changed: all groups go on as before.\n", strings.TrimSpace(why))
		return 1
	}
	said := g.askAll(g.numbers(), func(int) string { return askRelease }, gaveUp)
	if bad := said.failed(); len(bad) > 0 {
		return refuse(said.only(bad).together(len(g.live())))
	}
	are := map[int]releaseNote{}
	for k, r := range said {
		var is releaseNote
		if err := json.Unmarshal([]byte(r.text), &is); err != nil {
			return refuse(fmt.Sprintf("raisinserve: group %d: %v", k, err))
		}
		are[k] = is
	}
	ks, err := groupsBack(are)
	if err != nil {
		return refuse("raisinserve: " + err.Error())
	}
	g.sayAway(out)
	if len(ks) < len(g.live()) {
		fmt.Fprintf(out, "Only %s: the others run that release already.\n", numbered(ks))
	}
	ask := func(option func(k int) string) func(int) string {
		return func(k int) string {
			text, _ := json.Marshal(rollbackAsk{Option: option(k), Of: are[k].Number})
			return "--rollback " + string(text)
		}
	}
	said = g.askAll(ks, ask(func(int) string { return "--rollback=check" }), gaveUp)
	lists := map[int]string{} // of the groups that have problems
	for _, k := range said.failed() {
		m := problemsList.FindStringSubmatch(said[k].text)
		if m == nil {
			return refuse(said.only(said.failed()).together(len(g.live())))
		}
		lists[k] = m[1]
	}
	fmt.Fprint(out, said.summary(len(g.live())))
	list := ""
	if len(lists) > 0 {
		text, _ := json.Marshal(lists) // (by group)
		list = fmt.Sprintf("%x", sha256.Sum256(text))[:8]
		fmt.Fprintf(out, "Check failed in %s (list %s).\n", numbered(slices.Sorted(maps.Keys(lists))), list)
	} else {
		fmt.Fprintln(out, "Check passed.")
	}
	accepted, accepting := strings.CutPrefix(option, "--rollback=accept:")
	if !accepting {
		accepted = ""
	}
	switch {
	case option == "--rollback=check", accepted != list:
		if accepting && list == "" {
			fmt.Fprintln(out, "There is no problem to accept: --rollback alone does it.")
		} else if accepting {
			fmt.Fprintf(out, "That isn't the list you accepted (%s).\n", accepted)
		}
		fmt.Fprintln(out, "Nothing was changed. The server goes on, and later events aren't covered.")
		if list != "" {
			fmt.Fprintf(out, "To roll back all the same: --rollback=accept:%s\n", list)
		}
		if list != "" || accepting {
			return 1
		}
		return 0
	}
	select {
	case <-gaveUp:
		return 1
	default:
	}
	said = g.askAll(ks, ask(func(k int) string {
		if id, ok := lists[k]; ok {
			return "--rollback=accept:" + id
		}
		return "--rollback"
	}), nil)
	bad := said.failed()
	if len(bad) == 0 {
		fmt.Fprintln(out, "Rolled back: all groups run the release before. --upgrade brings in another (with --release also the one that was rolled back).")
		fmt.Fprint(out, said.asides(len(g.live())))
		return 0
	}
	done := slices.DeleteFunc(said.all(), func(k int) bool { return slices.Contains(bad, k) })
	fmt.Fprint(out, said.only(bad).together(len(g.live())))
	if len(done) == 0 {
		fmt.Fprintln(out, "Not rolled back: no group has gone back.")
		return 1
	}
	fmt.Fprint(out, said.only(done).asides(len(g.live())))
	fmt.Fprintf(out, "Not rolled back: %s. Ask for the rollback again, and only those will go back, as the others have.\n", numbered(bad))
	return 1
}

var (
	problemsList = regexp.MustCompile(`(?m)^Check failed: .* \(list ([0-9a-f]+)\)\.$`)
	// what a check says of how many events, and of what it comes to (release/rollback.ray's report)
	rollsBack = regexp.MustCompile(`^Roll back (release \d+) \(.*?\) to (release \d+) .* ([0-9,]+) events? since then\.$`)
	counted   = regexp.MustCompile(`^  ([0-9,]+) (appl|refused|repeated|set aside)`)
	sentAway  = regexp.MustCompile(`^Sent to other systems: ([0-9,]+) different, ([0-9,]+) extra, ([0-9,]+) missing$`)
	comesTo   = regexp.MustCompile(`^(Check (passed|failed)|Nothing was changed|Checked up to event|To roll back all the same)`)
)

// summary is what the checks of all come to: how many events together, and the
// rest as each group said it.
func (r reports) summary(of int) string {
	names := map[string]string{"appl": "apply", "refused": "refused, and stay so", "repeated": "repeated, and ignored", "set aside": "set aside"}
	number := func(text string) (n int) {
		fmt.Sscan(strings.ReplaceAll(text, ",", ""), &n)
		return
	}
	head, events, sums, sent := "", 0, map[string]int{}, [3]int{}
	rest := reports{}
	for k, one := range r {
		var lines []string
		for _, line := range strings.Split(one.text, "\n") {
			if m := rollsBack.FindStringSubmatch(line); m != nil {
				head = fmt.Sprintf("Roll back %s to %s", m[1], m[2])
				events += number(m[3])
			} else if m := counted.FindStringSubmatch(line); m != nil {
				sums[m[2]] += number(m[1])
			} else if m := sentAway.FindStringSubmatch(line); m != nil {
				for i := range sent {
					sent[i] += number(m[i+1])
				}
			} else if !comesTo.MatchString(line) {
				lines = append(lines, line)
			}
		}
		rest[k] = &report{text: strings.Join(lines, "\n")}
	}
	var out strings.Builder
	fmt.Fprintf(&out, "%s. In all groups together, %d events since then.\n", head, events)
	for _, name := range []string{"appl", "refused", "repeated", "set aside"} {
		if sums[name] > 0 || name == "appl" {
			fmt.Fprintf(&out, "  %d %s\n", sums[name], names[name])
		}
	}
	fmt.Fprintf(&out, "Sent to other systems: %d different, %d extra, %d missing\n", sent[0], sent[1], sent[2])
	out.WriteString(rest.together(of))
	return out.String()
}

// asides is what else there is to know once the groups have gone back.
func (r reports) asides(of int) string {
	rest := reports{}
	for k, one := range r {
		var lines []string
		for _, line := range strings.Split(one.text, "\n") {
			if strings.HasPrefix(line, "The events set aside") || strings.HasPrefix(line, "Files not written") || pausedFor.MatchString(line) {
				lines = append(lines, line)
			}
		}
		rest[k] = &report{text: strings.Join(lines, "\n")}
	}
	return rest.together(of)
}
