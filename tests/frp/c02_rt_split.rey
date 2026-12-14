# frp: 2.13 direct
# Referential transparency, "don't modify state visible outside" (table
# 2.1), the example: from timestamped mouse events, the positions of
# mouse-down events and the time of the last one. Sodium: filter, map
# to a tuple, then split it with two maps, one held.
#
# Here, the filter is a definition with a trigger that fires on each
# mouse event, and is "no event" (keeps its value) when it isn't a down;
# each part is a definition reading it: no tuple or split needed. Before
# the first down, down is None (it hasn't fired: an explicit None), and so
# are its parts.
mouse:
    type: "move"
    x: 0
    y: 0
    time: 0
down on mouse: mouse if mouse.type == "down"
down_pos : (down.x, down.y)
last_down_time : down.time
print("down at", down_pos, "time", last_down_time)
