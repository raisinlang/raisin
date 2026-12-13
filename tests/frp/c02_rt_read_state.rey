# error: function to_km refers to reactive variable rate (pass it as an argument instead)
# frp: 2.13 direct
# Referential transparency, "don't read state from outside the function"
# (table 2.1): Sodium can only ask you not to; a lambda that reads a
# mutable variable compiles and silently goes stale. Here a function
# can't refer to a reactive variable at all (a compile error): state
# comes in as arguments, so what a computation depends on is visible at
# top level.
rate : 1.6

def to_km(miles):
    return miles * rate

km : to_km(10)
