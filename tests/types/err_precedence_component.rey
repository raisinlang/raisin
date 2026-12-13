# Operator precedence is checked on the source as written, so in a
# component's body once (not once per instance). An argument of an
# instance is substituted into the body as an expression, but not
# parenthesized there: checking after expansion saw `a ?? 0` below as an
# operand of `+`, and `b ?? base` as `b ?? (a ?? 0)`, a `??` grouping to
# the right (which crashed the checker). Only the error in comp2 is one.
a : 1
b : 2
held : True

def comp(n, base):
    v : n + 1
    w : (b ?? base) - base
    return struct(v = v, w = w)

c : comp(a ?? 0, a ?? 0)

def comp2(n):
    v : n ?? 0 == 1
    return v

d1 : comp2(a)
d2 : comp2(a)
