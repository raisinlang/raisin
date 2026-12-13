# frp: 8.5 direct
# split (listing 8.6): packets of numbers, each number processed in a
# transaction of its own, accumulated: sending [100, 15, 60] then [1, 5]
# prints 100, 115, 175, 176, 181.
#
# A split (`n : *packet`, EXTENSIONS.md "Splits") makes each element of
# the list an event of n in an update of its own, right after the
# packet's: the accumulator is the plain one for single numbers, and
# knows nothing of packets, as with Sodium's split.
packet : []
n : *packet
total on n: total + n
print("total:", total) if (total ?? 0) else None   # (once there is one)
