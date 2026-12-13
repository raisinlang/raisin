# In a lone struct block, a field reading another field of the block (by
# name, or as x.f) reads it as just computed in this computation: fields
# are computed after the fields they read, wherever those are in the
# block; a field reads only itself as it was. And partial updates
# recompute a field when a field that it reads changed, as for a
# relation's member.

request : struct(id = "", qty = 0)
report : struct(id = "")

state:
    pending: request.id
    acked: (pending == report.id) ?? False
    # reads acked as just computed (not as it was)
    qty: request.qty if acked else 0
    # reads a field after it: computed first, so as just computed too
    early: late + 0
    late: request.qty * 10
    # its own previous value
    count: count + 1

print(state)
