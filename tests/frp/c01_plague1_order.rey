# frp: B.1 direct
# Plague 1, unpredictable order (appendix B.1): one click deselects the
# triangle and selects the octagon. With listeners, the cursor flickers
# to a crosshair between the two events, depending on the order the
# listeners were registered in. Sodium: both events are in one
# transaction, and the cursor is computed once, after both.
#
# Here, the items are a relation (a member per item, from standard
# input), and the cursor an observer of its list. An input line is one
# transaction: the two changes on the second line below give one
# output, an arrow; given on separate lines, they are two transactions
# and the crosshair shows in between, as in Sodium with two separate
# send()s outside a transaction.
a selection:
    name: ""
    on: False

def cursor(items):
    return "arrow" if [i for i in items if i.on] else "crosshair"

print("cursor:", cursor(selection))
