# frp: 6.2.4 direct
# line-stretch (listing 6.3): on mouse-up, draw a line from the latest
# mouse-down position, and a cross at every down and up. RxJS:
# sMouseUp.withLatestFrom(sMouseDown, ...), which, unlike Sodium's
# snapshot of sMouseDown.hold(null), outputs nothing if there has been
# no mouse-down yet.
#
# The crosses are a definition with triggers, firing on each down and
# up. The line is a snapshot of the last down on each up: `line on up`,
# which reads down without depending on it. withLatestFrom's "nothing
# until there has been a mouse-down" is down being None until it fires.
down:
    x: 0
    y: 0
up:
    x: 0
    y: 0
cross on down, up: down ?? up
print("cross at (%d,%d)" % (cross.x, cross.y)) if (cross ?? False) else None

down_at on down: (down.x, down.y)
line on up: (down_at + (up.x, up.y)) ?? None    # None (no line) before any down
print("line", line) if (line ?? False) else None
