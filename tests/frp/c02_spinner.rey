# frp: 2.9 direct
# spinner (listing 2.7): + and - buttons accumulate into a value.
# Sodium: sDelta = sPlusDelta.orElse(sMinusDelta); value is a CellLoop,
# looped to sDelta.snapshot(value, (d, v) -> d + v).hold(0): hold,
# snapshot and a forward reference, in an explicit transaction.
#
# A self-reference is the accumulator: `value : value + delta.d` reads
# value's previous value (Sodium's snapshot of the old value, 2.9.4) and
# is recomputed only when delta changes. On startup the previous
# value is the identity, 0 here, so hold's 0 is implicit; the deltas
# need a "no click yet" value (d: 0) so that startup's merge (plain
# `??`) adds nothing.
plus:
    clicked: False
minus:
    clicked: False
plus_delta:
    d: 1 if plus.clicked else 0
minus_delta:
    d: -1 if minus.clicked else 0
delta : plus_delta ?? minus_delta
value : value + delta.d
print("value:", value)
