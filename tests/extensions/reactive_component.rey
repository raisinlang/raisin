# Components (reactive variables): a def whose body holds reactive
# definitions, instantiated by top-level reactive definitions. Each
# instance gets its own copies of the definitions (s1.value, s2.value),
# with the arguments in place of the parameters (a reactive variable
# passed is read by reference, a constant is a constant); the instance
# itself is the return value. Input: reactive_component.in.

def spinner(plus, minus, init = 0):
    """+ and - buttons and a value."""
    value on plus, minus: (value if value else init) + (1 if plus ?? False else 0) - (1 if minus ?? False else 0)
    text : "[%d]" % (value ?? init)
    return struct(value = value ?? init, text = text)

plus1:
    n: 0
minus1:
    n: 0
plus2:
    n: 0
s1 : spinner(plus1, minus1)
s2 : spinner(plus2, minus1, init = 10)     # minus1 is shared: both go down
print("s1", s1.text, "s2", s2.text)

# a component made of a component, a parameter that a comprehension's
# variable shadows, and a reactive variable of the program read directly
scale : 1

def labeled(label, plus, minus, x = 3):
    sp : spinner(plus, minus, init = x)
    shown : label + " " + sp.text + " " + str([x * 2 for x in [scale]])
    return shown

l1 : labeled("count:", plus2, minus1)
print(l1)

# an instance's output, given to another component
def doubler(v):
    d : v * 2
    return d

twice : doubler(s1.value)
print("twice s1:", twice)
