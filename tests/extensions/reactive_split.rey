# Splits: `name : *list` (EXTENSIONS.md, "Splits"). Each element of the
# list is an event of name, in an update of its own, right after the one
# that made the list; a split of a split's item is applied right after
# that item (lines, then each line's words). A None splits nothing (an
# unfired trigger, a filter); an item whose update fails is reported,
# and the rest of its list is dropped.
text : []
line : *text
word on line: *line.split(" ") if line != "skip" else None
count on word: count + 1
print("line:", repr(line ?? "-"), "| word:", repr(word ?? "-"), "| words:", count ?? 0)

nums : []
d : *nums
q : 100 // d
print("q:", q)
