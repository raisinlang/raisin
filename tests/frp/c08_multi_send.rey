# frp: 8.1.2 n/a
# Multiple send()s in a single transaction (8.1.2): a stream has at most
# one event per transaction, so two sends to one StreamSink in an
# explicit transaction keep the last by default, or are combined by a
# function given to the sink: with (a, b) -> a + b, sending 1, then 5
# and 7 in one transaction, then 100 gives 1, 12, 100.
#
# Not applicable: an input line is a transaction, and it gives a lone
# variable at most one value (`s : 5; s : 7` is refused, "s is given a
# value twice on this line"). Sends to one input can't coincide, so there
# is nothing to combine: the host, which composes the line, combines two
# values for one input before sending (`s : 12`). Several *different*
# inputs in one line are what a transaction is for (an event with its
# time, a form's fields); a relation may be given several members.
s : 0
print("s:", s)
