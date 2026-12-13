# frp: 11.4 direct
# Unit testing FRP code (11.4): the chapter 4 Keypad, tested by sending
# keys into its input streams and sampling its value (17 after 1, 7),
# with its beep stream held into a cell to check it fired. FRP has no
# implicit state, so modules are testable by construction.
#
# The keypad is a component (as in c04_pump), so a test instantiates it
# alone, with its inputs, and checks its outputs: input lines in, the
# observers' output compared (every test in this directory works so).
# Its pure step function is tested directly too, as plain code.
def key_step(k, key, cleared, active):
    if cleared:
        return struct(value = 0, beeps = k.beeps)
    if not key or not active or key.key == "":
        return k
    if key.key == "C":
        return struct(value = 0, beeps = k.beeps + 1)
    x10 = k.value * 10
    if x10 >= 1000:
        return k              # no beep
    return struct(value = x10 + (int(key.key) ?? 0), beeps = k.beeps + 1)

K0 = struct(value = 0, beeps = 0)

def keypad(keys_in, clear, active):
    kp on keys_in, clear: key_step(kp if kp else K0, keys_in ?? False, clear ?? False, active)
    return kp ?? K0

# the pure function, tested directly (at load time)
def assert_eq(what, got, want):
    if got != want:
        fail("%s: got %r, want %r" % (what, got, want))

assert_eq("1 then 7", key_step(key_step(K0, struct(key = "1"), False, True), struct(key = "7"), False, True).value, 17)
assert_eq("a fourth digit doesn't beep", key_step(struct(value = 123, beeps = 3), struct(key = "4"), False, True), struct(value = 123, beeps = 3))

# the component, under test: its inputs, and its outputs observed
key:
    key: ""
clear:
    cleared: True
active : True
ke : keypad(key, clear, active)
print("value", ke.value, "beeps", ke.beeps)
