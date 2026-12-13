# frp: 2.10 direct
# nonegative (2.10): the spinner, with sUpdate filtered so that value
# can't go below 0: sDelta.snapshot(value, ...).filter(n -> n >= 0).
#
# A filter is a definition that keeps its previous value (a
# self-reference) when the event doesn't pass: `value : n if n >= 0
# else value`. Keeping the value means not changing, so nothing reading
# value is recomputed: the event stops there, as a filtered event does.
plus:
    clicked: False
minus:
    clicked: False
plus_delta:
    d: 1 if plus.clicked else 0
minus_delta:
    d: -1 if minus.clicked else 0
delta : plus_delta ?? minus_delta
value : value + delta.d if value + delta.d >= 0 else value
print("value:", value)
