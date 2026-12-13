# frp: 2.13 direct
# typecheck: reactive variable 'recorded' may mutate a collection that existed before it was computed
# Referential transparency, "don't modify state visible outside the
# function" (table 2.1). Sodium relies on discipline. Here, once startup
# ends, the module's non-reactive values are frozen: mutating one is an
# error, which (with contagious None) becomes a None. A definition that
# gets it fails its update, which is undone and reported, and the program
# goes on; and the type checker rejects definitions that mutate what they
# didn't make (host/typecheck.mjs). Below, an observer keeps a log the
# "listener" way: after startup, its append is a None that nothing keeps,
# so it is dropped, silently; record's assignment fails as a statement,
# which makes the call None, and the update is refused.
log = []
price : 1
total : price * 3
log.append(total)             # startup may mutate: it runs once
print("log:", log)

seen = {}

def record(x):
    seen[x] = True            # a statement: its error makes record's call None
    return x

recorded : record(total)      # an update would mutate log: refused
