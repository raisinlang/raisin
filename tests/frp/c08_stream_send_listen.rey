# frp: 8.1.1 direct
# Sending to and listening to a stream (listing 8.1): a StreamSink sX,
# sXPlus1 = sX.map(x -> x + 1), a listener printing it; send 1, 2, 3
# prints 2, 3, 4. Here sending is an input line, and listening an
# observer. A send of the same value again is an event in Sodium (it
# prints 4 again). A plain definition is a cell: x_plus_1 below misses
# the repeated 3, as its value doesn't change. A definition with a
# trigger is a stream: `sx_plus_1 on x` fires on every send.
x : 0
x_plus_1 : x + 1
print("x + 1:", x_plus_1)

sx_plus_1 on x: x + 1
print("sx + 1:", sx_plus_1) if (sx_plus_1 ?? False) else None
