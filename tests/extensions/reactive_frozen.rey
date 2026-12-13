# After startup, the main module is frozen (as a loaded module is
# once it has run): what updates run can't mutate non-reactive variables,
# directly, through a function, a default value or a closure. Such an
# error becomes a None; an update left with one is undone, and the program
# carries on.
log = []
counts = {"n": 0}

def remember(x, seen = []):
    seen.append(x)
    return len(seen)

def make_counter():
    box = [0]
    def bump():
        box[0] += 1
        return box[0]
    return bump

bump = make_counter()

# all of these mutate freely during startup
log.append("start")
counts["n"] += 1
print(remember(1), bump())

x : 1
y : x * 10
print("y is", y, "log", log)
z : [x, y]  # a reactive value is not frozen by the module's freezing
log_len : len(log) + x
# each fails when it runs: the update gets a None from the error, and
# is undone (but m4: inside remember, the error makes seen.append(x)
# None, which remember drops: it returns len(seen), still 1, and the
# update stands, with nothing reported)
m2 : log.append(x) if x == 2 else 0
m3 : counts.update(n = x) if x == 3 else 0
m4 : remember(x) if x == 4 else 0
m5 : bump() if x == 5 else 0
print("z is", z, "fresh", [x] + [y])


# option:unchecked (it has type errors: this tests what the run time does with it)
