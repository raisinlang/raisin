# frp: B.2 direct
# Plague 2, missed first event (appendix B.2): Demander persists its
# requestConnect() state, so the connection comes up during
# initialization, before Talker has registered its listener; Talker never
# hears online() and never talks. Sodium: the state is a cell, and
# initialization is one transaction, so a Talker built after the
# connection still sees it.
#
# Here, online is state (a lone variable), and startup computes
# every definition and runs every observer top to bottom, whatever their
# order, before any input is read. So the talker, written after the
# connection came up, sees it: there is no event to miss. (And no update
# can arrive before the top level ends: host/run.mjs applies standard
# input only after it.)
requested : True              # Demander: persisted, true at start
online : requested            # the connection completes at once (localhost)

# ... much later in initialization ...
talking : "talking to server" if online else "idle"
print("talker:", talking)
