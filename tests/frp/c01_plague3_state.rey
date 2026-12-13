# frp: B.3 direct
# Plague 3, messy state (appendix B.3): the Connector has four states
# (OFFLINE, CONNECTING, ONLINE, TEARING_DOWN) and five input events
# (requestConnect true/false, connection up, connection failed, a
# client's tear-down acknowledgment); 4 x 5 combinations, plus edge
# cases: the connection completing synchronously, zero clients (skip
# TEARING_DOWN), a client acknowledging synchronously.
#
# Sodium's shape for this: merge the events into one stream and
# accumulate the state with a pure step function (accum, chapter 2.9),
# the merge combining simultaneous events (merge with a function, 2.6.1).
# Here: a definition with triggers, `conn on connect, net, ack: ...`,
# recomputed only when one of the events fires. Each trigger that fired
# in the update is present, the others read as None (`connect ?? False`),
# so simultaneous events are all seen, applied in an order step chooses.
# The edge cases need no code of their own: "synchronous" is two events
# in one input line.

connect:                      # requestConnect()
    on: False
net:                          # the network connection
    status: "down"            # "up", "failed"
    sessions: 0               # active sessions, once up
ack:                          # a client acknowledges tear-down
    n: 1

def step(c, connect, net, ack):
    want, status, sessions, pending = c.want, c.status, c.sessions, c.pending
    if connect:               # first requestConnect(), then the network, then acks
        want = connect.on
        if want:
            status = "down"   # a new attempt
        elif c.phase == "ONLINE":
            pending = sessions    # tear down each active session
            status = "down"
    if net:
        status, sessions = net.status, net.sessions
    if ack:
        pending = max(0, pending - 1)
    if want:
        phase = "ONLINE" if status == "up" else "CONNECTING" if status == "down" else "OFFLINE"
    else:
        phase = "TEARING_DOWN" if pending > 0 else "OFFLINE"
    return struct(phase = phase, want = want, status = status, sessions = sessions, pending = pending)

START = struct(phase = "OFFLINE", want = False, status = "down", sessions = 0, pending = 0)
conn on connect, net, ack: step(conn if conn else START, connect ?? False, net ?? False, ack ?? False)
shown : conn ?? START
print(shown.phase, "(network %s)" % shown.status)
