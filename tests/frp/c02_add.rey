# frp: 2.11 direct
# add (listing 2.8): two text fields, parsed as integers (0 if not a
# number), and their sum: a.lift(b, (a_, b_) -> a_ + b_). A definition
# reading two variables is a lift of any arity.
txt_a : "5"
txt_b : "10"

def parse_int(t):
    return int(t) if t.isdigit() else 0

total : parse_int(txt_a) + parse_int(txt_b)
print("sum:", total)
