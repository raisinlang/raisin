# frp: 6.2.3 direct
# connect-the-dots (listing 6.2): draw a line from the last click to this
# one, the first from (0, 0). RxJS: sMouseDown.scan(initial, (last, e) ->
# line from last's end to e); Sodium: accum. A self-reference is scan:
# the line's start is the previous line's end. (Startup, before any
# click, would draw a line from (0, 0) to the default click position;
# the observer skips it.)
click:
    x: 0
    y: 0
line : struct(x0 = line.x1 if line else 0, y0 = line.y1 if line else 0, x1 = click.x, y1 = click.y)
print("line (%d,%d) -> (%d,%d)" % (line.x0, line.y0, line.x1, line.y1)) if click.id > 1 else None
