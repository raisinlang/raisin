# Time: a program with a source `time` and a variable `alarm` (the time it
# next wants to wake) has its alarms fired at exactly their time: before
# an input that moves time past an alarm, the runtime applies `time :
# <alarm>` as an update of its own. Here, the book's periodic timer
# (listing 9.7): a tick every 1000 (ms), and "main" events at the times
# the input gives; the ticks come at 1000, 2000, ... however the input
# samples time. Input: reactive_time.in.
time : 0
main:
    n: 0
PERIOD = 1000
ticks on time: (ticks if ticks else 0) + 1 if time >= ((ticks if ticks else 0) + 1) * PERIOD else None
alarm : ((ticks ?? 0) + 1) * PERIOD
print("%d timer" % (ticks * PERIOD)) if ticks ?? False else None
seen on main: time
print("%d main" % seen) if (seen ?? -1) >= 0 else None
