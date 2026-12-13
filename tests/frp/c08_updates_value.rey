# frp: 8.4 direct
# updates and value (8.4, listings 8.4, 8.5): Operational.updates(x)
# is a stream of x's steps (not its current value); value(x) fires
# once with the current value, then the steps (listing 8.5 shows the
# trap: outside a transaction, the first value is missed). Neither
# filters out equal values.
#
# Every observer is value(x) in a transaction: it runs with the current
# value on startup (so listing 8.5's trap can't happen), then
# after each step. updates(x) is a definition with x as its trigger:
# it fires on each step, not on startup. (Unlike Sodium, a
# computed variable's steps are only real changes; an assigned one, as
# here, steps on every assignment.)
x : 1
print("value:", x)
updates on x: x
print("updates:", updates) if (updates ?? False) else None
