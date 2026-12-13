# frp: 4.4 direct
# The petrol pump's LifeCycle (listing 4.4): three nozzles; lifting one
# starts a fill with its fuel (sStart, only if no fill is active), and
# hanging up that nozzle, and only that one, ends it (sEnd); fillActive
# is the selected fuel or none. Sodium: whenLifted / whenSetDown per
# nozzle, merged with orElse, sStart filtered by a snapshot of
# fillActive, and fillActive a CellLoop holding the merge of the start
# and end mapped to Optional.
#
# Here the nozzles are sources that carry their fuel, merged as they
# are (nozzle : nozzle1 ?? nozzle2 ?? nozzle3), and the fill is a fold
# over the merged events. start and end are the fold's own transitions
# (counters, so that two fills are two events). No fill is fuel 0, not
# None: with contagious None, None is what went wrong, and `x == None`
# doesn't compile, so Sodium's Optional<Fuel> has no direct counterpart.
nozzle1:
    fuel: 1
    up: False
nozzle2:
    fuel: 2
    up: False
nozzle3:
    fuel: 3
    up: False
nozzle : nozzle1 ?? nozzle2 ?? nozzle3

F0 = struct(active = 0, starts = 0, ends = 0)

def step(f, n):
    if n.up and f.active == 0:
        return struct(active = n.fuel, starts = f.starts + 1, ends = f.ends)
    if not n.up and f.active == n.fuel:
        return struct(active = 0, starts = f.starts, ends = f.ends + 1)
    return f              # another nozzle, ignored while a fill is active

fill : step(fill if fill else F0, nozzle)
fill_active : fill.active
delivery : "FAST%d" % fill_active if fill_active else "OFF"
print("fill active:", fill_active, "| delivery:", delivery, "| starts", fill.starts, "ends", fill.ends)
