# unrepr(s): the value whose repr() is s (an extension: EXTENSIONS.md,
# "unrepr"). Every value repr writes as a literal comes back equal, of the
# same type, with the same repr.
VALUES = [
    None, True, False,
    0, -5, 123456789012345678901234567890, -98765432109876543210987654321,
    1.0, -0.0, 1e100, 0.1, 1e-07, -2.5e-300, float("inf"), -float("inf"),
    "", "abc", "é\n\"\\\t\x00\x7f\r", "​\U0001F600", "'single'",
    b"", b"a\x00\xff\"", b"\xe9t\xc3\xa9",
    (), (1,), (1, "two", (3.0,)),
    [], [1, [2, [3, []]]],
    {}, {1: None, "a": [1], (1, 2): {}, False: b"x"},
    set(), set([1, "a", (2,)]),
    struct(), struct(b = 1, a = struct(c = (2,), d = [set([3])])),
    range(3), range(1, 5), range(1, 5, 2), range(5, -1, -2), range(0),
]

def round_trips():
    for v in VALUES:
        r = repr(v)
        u = unrepr(r)
        if u != v or type(u) != type(v) or repr(u) != r:
            print("different:", r, "->", repr(u))
    print(len(VALUES), "values round-trip")

round_trips()

# NaN isn't equal to itself, as a float compared: by its repr
print(repr(unrepr(repr(float("nan")))), type(unrepr("nan")))

# what is made is new, and not frozen, whatever it was
L = [1, 2]
c = unrepr(repr(L))
c.append(3)
print(c, L)

# spaces between tokens, single quotes, a trailing comma, octal escapes
print(unrepr(" [ 1 , ( 2 , ) , { 'k' : -3.5e2 , } , ] "))
print(repr(unrepr('"\\101\\x42\\u0043"')))
print(unrepr("struct( x = [ ] )"), unrepr("set( [ ] )"), unrepr("+7"), unrepr("-inf"))
