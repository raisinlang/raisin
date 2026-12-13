# Forward references: in a definition with triggers, a read of a reactive
# variable defined later is its value from before the update (not a
# dependency): a loop, as Sodium's CellLoop. Here a keypad's gate reads
# whether it is active, which is computed (below) from the keypad's own
# value: the fourth digit is refused. Input: reactive_on_forward.in.
key:
    d: 0
value on key: ((value if value else 0) * 10 + key.d) if active else None   # active: defined below
print("value:", value ?? 0)
active : (value ?? 0) < 100      # the keypad locks at 3 digits
print("active:", active)
