# frp: 2.8 direct
# translate (listing 2.6): the user types, and the text is captured,
# translated into mock Latin, only when Translate is clicked:
# translate.sClicked.snapshot(english.text, ...).hold("").
#
# snapshot reads a cell without depending on it. A definition with a
# trigger is that: `latin on translate: ...` is recomputed only when
# translate fires, and its read of english is a snapshot. (live, below,
# is a plain definition: every read is a dependency, so it follows the
# typing, the book's label example.) Until the first click latin is None
# (it hasn't fired), and `?? ""` is hold's initial value.
english : "I like FRP"
translate:
    clicked: True

def latin_of(t):
    return " ".join([w + "us" for w in t.strip().split(" ")])

live : latin_of(english)
latin on translate: latin_of(english)
print("latin:", repr(latin ?? ""), "| live:", live)
