# error: reactive variable sessions used before its definition
# frp: B.6 direct
# Plague 6, accidental recursion (appendix B.6): a tear-down callback
# calls update() while update() is iterating over the sessions, which the
# callback mutates. Sodium: listeners can't send() into the graph
# (that's an error), and a cell's new value only shows in the next
# transaction.
#
# Here, no definition or observer can change a reactive variable: only
# input lines can. A definition can only read what is defined above it
# (or its own previous value), so a dependency cycle doesn't compile:
want : True
tearing_down : not want and sessions > 0
sessions : 0 if tearing_down else 2
