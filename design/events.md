# Garbage collecting events in Raisin

2026-12-23

**Status:** an event goes once the program has used it, unless the program says `keep`. This applies to inputs the program doesn’t define. Josh approved it, and it is built in [PR 123](https://github.com/raisinlang/raisin/pull/123), now merged. The three fixes that make old events cheaper are merged too ([PR 121](https://github.com/raisinlang/raisin/pull/121)).

## What keeping every event costs today

An input that the program doesn’t define, such as `fill`, keeps every event it has ever received. I ran a small order book with 100 orders and a growing number of fills, with the change feed on, as `raisinserve` and the REPL run it.

| Fills | Today | Change feed fixed | Fills also forgotten |
| --- | --- | --- | --- |
| 4,000 | 5.1 s | not run | 1.8 s |
| 8,000 | 23.0 s | not run | 2.4 s |
| 16,000 | 89.3 s | 3.8 s | 3.5 s |

The last two columns come from throwaway patches; the last one keeps only the newest fill. On 1,539 random events, both gave the same orders and errors as `main`.

There are three separate problems:

- **The change feed goes through every member on each event.** It only needs the ones that changed. This accounts for nearly all of the slowdown above.
- **Loading a snapshot is slower than replaying the events.** With 32,000 fills, a restart took 57 s from the snapshot and 9 s from the journal. Load time roughly quadruples when the events double. I haven’t traced the cause.
- **`raisinserve` never takes a snapshot.** I found nothing in its code that asks for one, so its journal grows forever and each restart replays all of it.

With the fills forgotten, the 32,000-fill snapshot shrank from 2.4 MB to 9 KB and loaded in 0.6 s.

## Forget by default, `keep` to hold on

```
an order on new(order, request) or matching(order, fill):
    id order_id: (request ?? order).order_id
    filled: (order.filled ?? 0) + (fill.qty ?? 0)
```

Here `request` and `fill` are inputs the program never defines. Each event would go once its update is done, because the order already holds what it needs.

```
keep request.id                # forever
keep quote.id for 30 * DAY     # for 30 days, by the program's `time`
```

### Rules

- **Only undefined inputs are forgotten.** A relation the program defines, such as `an order:` or `a user:`, keeps its members as today.
- **What was made from an event stays.** Forgetting a request doesn’t delete its order.
- **The newest event can still be read.** `last_price : fill.price` works as before.
- **In a relation’s block, a forgotten input reads as None unless it just arrived.** This is the rule `on` already has. For kept inputs, the block still finds the stored event that matches.
- **Listing a forgotten input is a compile error.** `[f for f in fill]` would say to add `keep fill.id`.
- **Forms that edit a stored request need `keep`.** `raisinserve` wouldn’t start without it, and would say which line to add.
- **Automatic keys are never reused.** Raisin remembers the highest key it has given.
- **Age comes from the `time` input, never the clock,** so a replay forgets the same events at the same points.

### What it does to existing programs

I tried the block rule in a throwaway patch. All 61 book scenarios, the extension tests and the partition tests gave the same output. My search found no program in the repo that lists an undefined input.

| Example | Change needed |
| --- | --- |
| payment, grpc, spa | none |
| order | `keep order_request.id`, for its edit form |
| tasks | `keep task_request.id`, for its edit form |

The admin pages and the API would show only the newest event of a forgotten input.

### The catch

A field that combines two inputs can change without an error:

```
left: (request.qty ?? 0) - (fill.qty ?? 0)
```

After a request for 100 and a fill of 30, this gives 70 today, because the block looks up the old request. With the new default it gives -30. The fix is `keep request.id`, or storing the quantity in the order. Nothing in the repo does this, and the checker can’t reliably tell it from fields that rightly read two inputs.

### A surprise it removes

Today a new order can pick up an old order’s fill. I created order A, filled 5, cancelled it, and created A again. The new order started with `filled = 5`. With the new default it starts at 0.

## With `once`

`once fill.id` recognizes a repeat by finding its id among the stored fills, so forgetting a fill must not forget its id.

- **The id outlives the event.** The fill goes, but Raisin keeps its id and a short fingerprint of its content. A repeat is still ignored, and the same id with different content is still refused.
- **Ids are kept forever by default,** so nothing is ever counted twice. I estimate about 30 bytes each, or 30 MB a day at a million events a day.
- **`once fill.id for 7 * DAY`** limits that, for inputs whose senders stop retrying. A repeat that arrives later counts as new.
- **gRPC needs the answer too.** A repeated request gets its original response, so that response must be kept as long as the id.

## With the journal and rollback

Forgetting removes events from the running program. The journal is separate, and [the rollback design](rollback.md) needs every event since the current release.

| Stored | Goes when |
| --- | --- |
| Event in the program’s memory and saved state | its update is done, unless `keep` says otherwise |
| Id remembered by `once` | its `for` time is up, or never |
| Journaled event from before the current release | the saved state covers it |
| Journaled event since the current release | the next release |

- PR 121 deletes no journaled events. The rollback work decides when they go.
- Rolling back still works after events are forgotten, because the old release replays the journal from its own saved state.
- A long-lived release keeps a long journal. An optional size limit could cap it, at the cost of no longer being able to roll back.

## Order of work

1. **Make the change feed and snapshot loading fast.** Done in PR 121.
2. **Saved state in `raisinserve`.** Done in PR 121, and since then with `--shards` too.
3. **Forgetting by default, with `keep x.id`.** Done in PR 123, with the checker rules, the remembered highest key, `--shards`, and ids that outlive their events for `once`.
4. **`keep x.id for ...` and `once x.id for ...`.** Done in PR 123. An input with `keep ... for` isn’t partitioned by `--shards`.
5. **gRPC calls and responses.** The program defines these, so they stay, and each request leaves some behind.

## Limits

- Forgetting can’t be undone from the running program. A later release that adds `keep` starts with only the events from then on.
- With `for`, events go only when a new `time` arrives, so a program that receives nothing forgets nothing.
- Relations that grow by a member per event, such as a log, are still the program’s to trim with `del`.
- Error lists such as `order_error` keep every error, as today.
- The admin’s history file also grows forever, and isn’t covered here.

## Decided

- **The new block rule applies to forgotten inputs.** It replaces the earlier rule, that a block finds the stored event that matches, for every undefined input without `keep`.
- **`once` keeps ids forever unless given a time.** An event’s `time` isn’t compared, nor its key when `once` names another field, because a retry may carry new ones.
