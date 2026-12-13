# Triggers (reactive variables): `x on t1, t2: expr` is recomputed only in
# an update in which a trigger changed; its other reads are snapshots
# (their current values, not dependencies). In expr, a trigger that didn't
# fire reads as None; a value that is None only because of one keeps x's
# value (in a struct block, each such field keeps its own). x counts as
# changed whenever it is computed (an event), even with the same value.
# It isn't computed on startup: until a trigger fires it reads as
# None (`??` gives a value till then), but as the identity in its own
# definition. Input: reactive_on.in.

click:
    n: 0
count on click: count + 1                 # a counter of events
print("count:", count ?? 0)

english : "I like FRP"
translate:
    go: True
latin on translate: " ".join([w + "us" for w in english.split(" ")])   # a snapshot of english
print("latin:", latin ?? "")

cleared on click: ""                      # an event mapped to a constant: fires each time
print("cleared fired, count", count) if cleared == "" else None

price : 10
total on click, price: (click and (count * 100)) ?? price   # click is None when only price changed
print("total:", total ?? -1)

a_ev:
    v: 0
b_ev:
    v: 0
latest on a_ev, b_ev:                     # each field keeps its own trigger's latest
    a: a_ev.v
    b: b_ev.v
print("latest:", latest)

big on a_ev: a_ev.v if a_ev.v > 2 else None   # a filter: None written is no event
print("big:", big ?? "-")

doubled : count * 2                       # None (explicit, as count's) until count fires: ...
print("doubled:", doubled)
safe : (count ?? 0) * 2                   # ... so ?? gives a value till then
print("safe:", safe)
