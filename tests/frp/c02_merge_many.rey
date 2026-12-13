# frp: 2.6.2 direct
# Collection variants of merge (2.6.2): Stream.orElse(list of streams).
# A merge takes any number of operands, `a ?? b ?? c`: the leftmost that
# changed in the transaction. (The variant with a combining function,
# merge(list, f), is a definition with triggers: see
# c02_merge_simultaneous.)
a : 0
b : 0
c : 0
any : a ?? b ?? c
print("any:", any)
