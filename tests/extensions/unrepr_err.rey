# status: 1
# unrepr fails on what repr writes with no literal form (a function), or
# anything else that isn't a value as repr writes it, saying where.
def f():
    pass

unrepr(repr([1, f]))
