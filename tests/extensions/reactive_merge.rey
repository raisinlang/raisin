# Merges (reactive variables): `x : a ?? b ?? ...` with every operand a lone
# reactive variable is a merge of events. In an update, x is the first
# operand that changed in it and isn't None, even if an earlier one isn't
# None; if each that changed is None, x keeps its value (and what reads it
# isn't re-run). On startup, it is plain `??`. Input:
# reactive_merge.in.

bar:
    x: 1
baz:
    x: 2
foo : bar ?? baz              # a merge
print("foo:", foo)

a : 1 ?? None                 # (may be None)
b : 10
n : a ?? b                    # a merge
plain : a ?? (b + 0)          # not a merge: b + 0 isn't a bare name
print("n:", n)
print("plain:", plain)

level : "high" if b > 50 else "mid"   # computed: changes only when it differs
low : "low" if b < 5 else "ok"
flag : level ?? low           # a merge of computed variables
print("flag:", flag)
