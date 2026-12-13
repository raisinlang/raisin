# status: 1
# Startup is a transaction: every error in it becomes a None, and it fails
# (the program ends, exit status 1) if it leaves an unhandled None: in a
# reactive variable (sale reads its own previous value, and there is none
# yet; half gets a division's error), in a global (table, found), or given to
# write_file. Each is reported, an error with its traceback; what was
# printed stays printed, and the file isn't written. The explicit Nones
# are fine: a literal None written in the definition (maybe), `?? None`
# (guess), a lone variable reading a relation with no member (last).

def ratio(a, b):
    return a // b

phase : "IDLE"
sale : struct(n = 1) if phase == "POS" else sale
n : 0
half : ratio(100, n)
safe : ratio(100, n) ?? 0
maybe : n if n > 0 else None
guess : ratio(100, n) ?? None
an order:
    item: ""
last : order.item
table = {"x": 1 // 0}
NAMES = {}
found = NAMES.get("x")         # a None passed along: unhandled too
flags = {"a": None}            # a literal None, written here: explicit
flags["b"] = None
write_file("out/reactive_startup_fail.txt", NAMES.get("file"))
print("printed", safe, maybe, guess, last)
