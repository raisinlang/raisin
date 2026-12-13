# Reactive values that hold themselves, or share a list, dict or set, are
# snapshotted and restored as they were (tests/snapshot.sh restarts this
# program from its snapshots): a change made through one place shows
# through the others, after a restart too.
FROZEN = [1, 2]
CYC = [0]
CYC.append(CYC)  # (frozen once the top level has run)

def made(n):
    l = [n]
    l.append(l)  # a list that holds itself
    s = [n]
    back = [n]
    st = struct(back = back)
    back.append(st)  # a cycle through a struct
    tags = set([n])
    return struct(
        loop = l,
        shared = {"a": s, "b": s, "t": (s, struct(x = s))},  # one list, in three places
        back = st,
        tags = (tags, [tags]),
        frozen = (FROZEN, [FROZEN], CYC),
    )

an item:
    n: req.n
    v: made(req.n)

def show(poke, items):
    for i in items:
        v = i.v
        v.shared["a"].append(poke)
        v.tags[0].add(poke)
        print(i.n, v.loop[1][1][1][0], len(v.loop),
              v.shared["b"], v.shared["t"][0], v.shared["t"][1].x,
              v.back.back[1].back[1].back[0],
              sorted(v.tags[1][0]), v.frozen[1][0], v.frozen[2][1][1][0])

poke : 0
show(poke, item)

# a relation's members, shared with another variable
everyone : [i for i in item]
print("everyone", [i.v.shared["b"][-1] for i in everyone], poke)

# option:unchecked (it has type errors: this tests what the run time does with it)
