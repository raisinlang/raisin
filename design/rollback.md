# Rolling back a Raisin release

2026-12-23

**Status: approved, and mostly built** ([PR 122](https://github.com/raisinlang/raisin/pull/122), [PR 126](https://github.com/raisinlang/raisin/pull/126), [PR 128](https://github.com/raisinlang/raisin/pull/128), and [PR 130](https://github.com/raisinlang/raisin/pull/130) for `--shards`). The reference is “Rolling back” in [EXTENSIONS.md](../EXTENSIONS.md). Still to do: running the old release alongside. The release-time warning compares which inputs and fields the two programs read, by name, not their types. This is the design as it was approved, so “today” means before it was built. One thing was built differently: what was sent is recorded beside the journal, in `FILE.releases/<n>/sent`, not in it.

**Proposal:** a rollback reverses the new code and everything it computed, but keeps what users and other systems sent in. The old release starts from its own state, saved at the moment of the release, and is given the events that have arrived since. Anything already published to the outside keeps the state it was published with. Nothing converts the new release’s state back into the old one’s, so nobody writes a “down” migration.

“Release” here means a new version of a Raisin program running with `--journal`.

The old release resumes from its own state, not the new one’s:

```mermaid
flowchart LR
    old["Old release runs<br>until the new one starts"] --> new["New release runs<br>its state isn’t used to go back"]
    old --> saved["State saved at release<br>with the old program"]
    new --> events["Events since release<br>accepted or published"]
    saved --> back["Old release resumes<br>after the rollback"]
    events --> back
```

## What happens today

There is no notion of a release: you start the old program on the same journal and see what happens. I ran small programs on `main` to find out.

| Case | Result today |
| --- | --- |
| The new release refused an event, and the old one would accept it | Going back applies it, although the sender was told it failed |
| A refused event is now accepted, and keys are numbered automatically | Later keys shift. An edit meant for the order with qty 5 changed a different order, with qty 50 |
| The new release added a variable, then took a `.snapshot` | The old release won’t start: “it has reactive variables the program doesn’t” |
| The new release changed a variable from a number to a string, then took a `.snapshot` | The old release starts with the string in its number variable, and its next update to that variable fails |
| Any `.snapshot` since the release | The events it covers are deleted, so they can’t be given to the old release |
| The program prints or writes files | A restart does it all again |

The same gap affects going forward. Without a snapshot, new code recomputes all of history: changing a fee from 1 to 2 turned an old total of 12 into 24. With a snapshot, the total stayed 12.

## How it would work

### 1. Each release is recorded

When the server starts with a program that differs from the one the journal last ran, that is a release. Before the new program takes any event, Raisin saves beside the journal:

- **the old program as it ran:** its compiled Wasm, options, templates and static files
- **what it read at startup:** file contents and the clock, so it starts with the same constants
- **its state** at that moment

It checks that the old program can load that state back. If it can’t, the release is refused, because it couldn’t be undone.

From then on, `.snapshot` keeps the events since the release instead of deleting them. They go when the next release replaces this one as the thing to roll back to.

### 2. Each event’s result can be found again

The journal holds what came in, but not what became of it. A rollback finds out by running the new release’s own saved program over its events again, which gives the same results and the same keys. So nothing extra is written for each event. `--shards` already journals the keys.

### 3. Rolling back gives the old release the accepted events

| New release | Old release | What rollback does |
| --- | --- | --- |
| accepted | accepts | Applies it, with the same key |
| accepted | refuses | Sets it aside and lists it, because the sender was told it worked |
| accepted | ignores part of it, such as a new field | Applies it and lists what was ignored |
| refused | either | Skips it, because the sender was told it failed |
| unknown, because the program crashed on it | either | Sets it aside and lists it |

Events that are set aside stay on disk, so you can send them again to a later release.

### 4. Published events keep the state they were published with

Once an event has gone out, such as an execution report, other systems rely on it. The old release must not work out a different version of it. Today it would: a new release that published a report with fee 10 had it turn into fee 5 when the old program ran on the same input.

**Nothing needs marking in the program.** Raisin does the sending, so it knows what went out. An event counts as published when Raisin sends it to another system. Today that means gRPC: each member of `M_call` or `M_response` that `raisinserve` sends. Any way of sending added to Raisin later, such as a webhook or a queue, would have to go through the same step, so it is covered from the start.

These don’t count as published:

- **Pages, `/api` and the change feed.** They show current state to whoever looks. If looking counted, nearly everything would be frozen and there would be nothing left to roll back. A program that acts on what it reads there should be sent events instead.
- **Files and printed output.** Files are rewritten to match the old release, and printing isn’t repeated (see the table below).

- **When it goes out:** the member’s full value and key are saved to the journal first, then sent.
- **On rollback:** the member gets its saved value in the same update that first produced it, instead of the one the old release computes. Whatever reads the relation, such as a total billed, is worked out from the published value.
- **Keys:** a published key is never given to anything else.
- **If the old release would have published something different, extra or missing:** the rollback fails its check, and nothing is sent or changed.
- **If the old release can’t hold it,** because the relation or a field doesn’t exist there: the saved value is kept, and the rollback fails its check too.
- **After the rollback:** new events change and publish members as usual, starting from the published state.

Only what was sent is saved this way. The state it was computed from, such as the order behind a report, is still worked out by the old release. If that would have led to a different event, the check in section 5 fails, so a mismatch can’t go unnoticed. State that must match what was sent, such as a sequence number or a filled quantity, should be read from the relation that was sent.

The same saved values would protect published events when a new release recomputes history.

### 5. Everything is replayed before anything changes

```
bin/raisinserve --journal=tasks.journal --rollback=check

Roll back to the release of Dec 20, 14:02. 1,204 events since then.
  1,197 apply
      5 were refused, and stay refused
      2 can't be applied: coupon (line 88), coupon (line 312)
Published: 3 different (report 41, 42, 57), 0 extra, 0 missing
State that will differ: 14 orders (fee), total 9,120 -> 8,870
Files that will change: report.csv

Check failed (list 7f3a): 2 events can't be applied, 3 published differently.
Nothing was changed. Checked up to event 1,204; the server is still running.
```

The check runs the old release on a copy, with printing, file writes and calls switched off, while the new one keeps serving.

**`--rollback=check` only checks.** It never switches, whatever it finds. While the server runs, its answer holds up to the last event it read, and it says which: “passes as of event 1,204; later events aren’t covered”. With the server stopped, no more events can arrive, so the answer is final.

`--rollback` runs the same check, and switches only if all of it passes:

1. **Replay on a copy.** The old release takes every event since the release, with its files, printing and sending held back. The new release keeps serving.
2. **Pause and catch up.** Requests wait while the last few events are replayed the same way.
3. **Decide.** If everything passed, Raisin switches, then writes the old release’s files. If anything failed, the copy is thrown away, the waiting requests go to the new release, and nothing outside has seen a thing.

The check fails if:

- an accepted event can’t be applied
- the old release would have published something different, extra or missing, gRPC calls and responses included
- the old release can’t hold a published value

State and files that differ are listed but don’t fail it, because undoing those is what a rollback is for.

**Going ahead after a failed check** takes an explicit `--rollback=accept:7f3a`, naming the list you read. If a new problem has turned up since, it fails again. This is needed because rolling back a release that published wrong values always fails the check: the old release would have published the right ones. What was sent stays as sent, and corrections are yours to send.

### 6. The switch is all or nothing

Replacing one small file, which names the current release, is the switch. A crash before it leaves the new release running, and a crash after it leaves the old one. Nothing from the new release is deleted, so a rollback can itself be undone.

After a rollback, a restart must not bring the bad release back just because its file is still on disk. Raisin keeps running the old release, and says so, until the program changes or you pass `--release`.

## What can’t be reversed

The outside world has already seen some things. The rule is to never repeat an effect, and never drop one silently.

| Effect | On rollback |
| --- | --- |
| Files the old release also writes | Rewritten once to what the old release would have left. A file changed by something else is left alone and listed |
| Files only the new release wrote | Left in place and listed |
| Printed output | Not printed again |
| gRPC calls and responses already sent | Kept as they were sent, and never sent again. Replies to calls are events, so the old release gets them |
| Events or calls only one of the two releases would send | The check fails. If you accept the list, nothing is sent, and corrections are yours to send |
| Pages and answers already shown | Stay as they were. The check lists the state that differs |

Calls need a lasting record of what was sent. From reading `serve/grpc.ray`, that list is rebuilt from current state on each start, so after a rollback a call could be lost or made twice.

## Making it safer still

- **A warning at release time.** The type checker can compare both programs’ inputs and say: “if you roll back, `coupon` events can’t be applied”. To avoid that, ship a release that accepts the new input first, and start sending it in the next one.
- **The old release running alongside.** It would take each event right after the new one, with its effects switched off. You’d learn about a problem event when it arrives, and rolling back would take moments. It costs about twice the computing, so it would be optional.

## Does the idea hold up?

I tried the core of it with a throwaway script on random order events, 12 sequences for each case.

| Case | Old program on today’s journal | Proposed way |
| --- | --- | --- |
| Both releases the same | right in 12 of 12 | right in 12 of 12 |
| New release stricter | wrong in 12 of 12 | right in 12 of 12 |
| New release looser | no single right answer to compare with | 45 events set aside, and every order that differed was one they touched |

This covered one small program and only its state. Files, calls, crashes and `--shards` were not tried.

**Published events** were tried separately, in a patched copy of the runtime. The new release doubled a fee, refused some orders and left out some reports. Over 200 random sequences:

| After rolling back | Old program recomputes | Published values put back |
| --- | --- | --- |
| Published members match what was sent | 0 of 200 | 200 of 200 |
| Totals match what was sent | not checked | 200 of 200 |
| Reports added later get unused keys | not checked | 200 of 200 |

The value has to go in at the moment the update reaches the relation. Correcting it afterwards would come too late for a running total, which would already have counted the old release’s value.

This trial had two published relations and one update per event. Real sending, crashes, alarms, a published relation the old release lacks, and `--shards` were not tried.

**The publishing part of the check** was tried in the same prototype, 200 sequences for each new release:

| New release | Rollbacks that passed |
| --- | --- |
| Same as the old one | 200 of 200 |
| Only refuses more orders | 200 of 200 |
| Doubles a fee and leaves out some reports | 0 of 200 |

## Limits

- **It relies on replay giving the same state.** [PR 117](https://github.com/raisinlang/raisin/pull/117) closes the main hole, clock and file reads in definitions.
- **One event set aside can affect others.** If it created an order, later events for that order may be refused too. They are listed as well.
- **Keys made inside the program can differ.** If a computed relation numbers its own members, a later event naming one could reach the wrong member. Taking the key from the input, as in `id: request.id`, avoids it. The check can flag the rest.
- **Error lists start again from the release.** Refused events are skipped, so the old release’s `x_error` relations won’t show them.
- **Only the previous release is kept.** An option could keep more, at the cost of disk space.
- **Values that can’t be saved block a release.** Today that means `time` values and proto messages.

**Loading a large saved state is slow today.** Tests for the [event garbage collection plan](events.md) took 57 seconds to load 32,000 stored fills (2.4 MB), and the time grew roughly with the square of the size. That needs fixing in step 1 below, because each release loads the state once to check it. A rollback would load it while the new release is still serving, so the pause itself should stay short.

## Building it

1. **Record releases and published events.** Published values have to be saved from the start, because they can’t be recovered later. Useful alone: old events stop disappearing, and a changed program can no longer load state that doesn’t fit.
2. **Check and roll back,** for state, files and everything sent over gRPC.
3. **Support for `--shards`.**
4. **The release-time warning,** then the old release running alongside.

## Questions for you

1. **Should events since the release be kept?** I recommend yes. The alternative is to restore the state exactly as it was at the release, which is simpler but loses everything users did since.
2. **What state should a new release start from?** Rollback works with either answer, but today it depends on whether a snapshot was taken. I’d carry the state over, so old totals don’t change by themselves. New or changed definitions then need a rule of their own, which deserves a separate design.
