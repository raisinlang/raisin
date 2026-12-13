# frp: 8.5.1 direct
# defer (8.5.1): a protocol where a timeout sets idle (a message may be
# sent) and also triggers a retry; the retry is gated by idle and must
# see it already set. In Sodium, cell updates are only visible in the
# next transaction (hold's implicit delay), so the retry is deferred to a
# new transaction to see idle true; without defer the gate would block
# it. (The book adds that a threaded style says this more naturally.)
#
# Each part is a definition, as in the book. The gate reads idle as it
# was before the update (a forward reference: idle depends on the send,
# so it comes after it), which is hold's delay; and defer is a split of
# one item, `retry on timeout: *[True]`: the retry comes in an update of
# its own, right after the timeout's, and sees idle set (Sodium's defer
# is split of a one-element list too).
initiate:
    msg: ""
timeout : False

msg on initiate: initiate.msg
retry on timeout: *[True]                 # defer: a new update
send on initiate, retry: msg if idle ?? True else None   # (idle: below, before this update)
idle on timeout, send: (send and False) ?? True          # a timeout sets it, a send clears it
log on send: log + [send]

print("sent:", log ?? [], "| idle:", idle ?? True)
