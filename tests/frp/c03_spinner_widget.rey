# frp: 3.1 direct
# SSpinner (listing 3.1): the spinner as a standalone widget, a class
# that any program can instantiate, here twice. Its text field is set by
# the user's typing or by + and - (a StreamLoop: the new text is the
# current value, parsed from the text, plus the delta), and its value is
# the text parsed as an integer.
#
# A component is that class: a def holding the reactive definitions, with
# the widget's inputs as parameters and its outputs as the return value,
# instantiated as often as wanted (`s1 : spinner(...)`), each instance
# with its own state. The StreamLoop is the self-reference of `text on
# typed, plus, minus`; a trigger that didn't fire reads as None.
def parse_int(t):
    return int(t) if t.lstrip("-").isdigit() else 0

def spinner(typed, plus, minus, init = "0"):
    text on typed, plus, minus: (typed.text if typed ?? False else
                                 str(parse_int(text if text else init) + (1 if plus ?? False else 0) - (1 if minus ?? False else 0)))
    value : parse_int(text ?? init)
    return struct(value = value)

typed1:
    text: "1"
plus1:
    n: 0
minus1:
    n: 0
typed2:
    text: "10"
plus2:
    n: 0
minus2:
    n: 0
s1 : spinner(typed1, plus1, minus1, init = "1")
s2 : spinner(typed2, plus2, minus2, init = "10")
print("spinner 1:", s1.value, "| spinner 2:", s2.value)
