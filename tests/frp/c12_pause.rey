# frp: 12.2 direct
# Pausing a game (listing 12.2): pausableClock(sPause, sResume, clock)
# gives a game clock that stops while paused: the pause time is a
# snapshot of the clock at sPause, and the time lost is accumulated at
# sResume (a snapshot of the pause time and the clock). Main clock 1 to
# 7, paused from 3 to 6: the game clock reads 3 throughout, then 4.
#
# The pause state is a fold triggered by the pause and resume events
# only (`pz on pause, resume`), reading the clock as a snapshot; a trigger
# that didn't fire reads as None (`pause ?? False`). (The book's two
# cells, the pause time and the time lost, would work as two definitions
# too: the time lost, defined first, reading the pause time as it was
# before the resume, a forward reference.) The game clock is then a lift,
# as in the book. (The book's listener prints on each
# transaction, including the pause and resume themselves; an observer
# prints only when a value changes.)
main_clock : 0.0
pause:
    kind: "pause"
resume:
    kind: "resume"

def step(s, paused, resumed, clock):
    if paused:
        return struct(paused_at = clock, lost = s.lost)
    if resumed and s.paused_at >= 0.0:
        return struct(paused_at = -1.0, lost = s.lost + (clock - s.paused_at))
    return s

START = struct(paused_at = -1.0, lost = 0.0)
pz on pause, resume: step(pz if pz else START, pause ?? False, resume ?? False, main_clock)
p : pz ?? START
game_clock : (p.paused_at if p.paused_at >= 0.0 else main_clock) - p.lost
print("main=%s game=%s" % (main_clock, game_clock))
