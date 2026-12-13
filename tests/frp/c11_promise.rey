# frp: 11.2 direct
# Promises (11.2, listings 11.4 to 11.6): a value available now or
# later; then() fires once when it is, whether it was delivered before
# (test 1, "Early") or after (test 2, "Late") the request; lift
# combines two promises, delivered when both are. Sodium builds it from
# once, hold of Optional, Operational.value and updates.
#
# A definition with a trigger is a promise: None until its delivery
# fires, then the value. once is a filter on its own previous value
# (`... if not promise1 else None`: a None written is no event). An
# observer prints it once it is there, early or late alike (statement
# order is irrelevant), and lift is a plain definition, None until both
# are delivered (it must say `?? None`: a definition that may be None
# says so, or an update in which it is would fail).
deliver1 : ""                 # the delivery streams (from the I/O)
deliver2 : ""
promise1 on deliver1: deliver1 if not promise1 else None     # once
promise2 on deliver2: deliver2 if not promise2 else None
both : (promise1 + " & " + promise2) ?? None                  # lift: None till both are there
print("then 1:", promise1) if (promise1 ?? False) else None
print("then 2:", promise2) if (promise2 ?? False) else None
print("then both:", both) if (both ?? False) else None
