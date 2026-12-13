# A reactive variable's value (a relation's members too) can't hold a
# function: it is kept in snapshots as its repr, which a function has none
# of. The checker follows functions through containers and fields, and
# through the Any that getattr, struct(**kw), `a or b` and the modules
# (math, time, proto) give: one made from a value that may hold a function
# may be one.
def double(x):
    return x * 2

OPS = struct(double = double)

def wrap(x):
    return [x]

n : 1
f : double                          # a function
g : wrap(double)                    # in a list, through a generic def
h : struct(op = lambda x: x, k = 1) # in a field
i : getattr(OPS, "do" + "uble")     # Any, from a struct of functions
k : struct(**{"a": double})         # Any, from a dict of functions
l : n or double                     # Any, from a function
m : math.floor                      # a module's member
t : "x".upper                       # a bound method
d : {double: 1}                     # a key

an item:
    qty: req.qty
    op: double                      # a relation's member
