# frp: 13.5 direct
# Refactoring (13.2 to 13.5): drag-and-drop where the element floats
# under the mouse while dragged (13.3) and moves when dropped, then a
# bug fix (13.4): a click shouldn't move the element, so a drag starts
# only once the mouse has moved 5 pixels from where it was pressed (a
# "pending" phase). Then the refactoring (13.5): in FRP, draw circles
# around groups of statements and make each a module (DragPending,
# Dragging, DrawFloating), its incoming arrows constructor arguments and
# its outgoing arrows fields: "refactoring is a breeze".
#
# Here each module is its own group of definitions, as in figure 13.8:
# DragPending (pending), Dragging (dragging, and the drop it makes),
# DrawFloating (floating), and the document, updated by the drop. The
# loop (the document depends on the drop, the drop on the drag, the drag
# on the pending phase, and the pending phase on the document, to find
# the element pressed) is closed by forward references, as Sodium closes
# it with a CellLoop: pending reads the document as it was before the
# update, and drop reads dragging as it was before the mouse-up. Each is
# a definition with triggers (the mouse; the document: the drop), so
# only its events recompute it.
mouse:
    kind: "none"              # "down", "move", "up"
    x: 0
    y: 0

DOC = [struct(id = "box", x = 10, y = 10, w = 20, h = 20)]
THRESHOLD = 5

def find(doc, x, y):
    for e in doc:
        if x >= e.x and x < e.x + e.w and y >= e.y and y < e.y + e.h:
            return e
    return struct(id = "", x = 0, y = 0, w = 0, h = 0)

def moved(e, dx, dy):
    return struct(id = e.id, x = e.x + dx, y = e.y + dy, w = e.w, h = e.h)

NONE_P = struct(active = False, elt = find([], 0, 0), x0 = 0, y0 = 0)
NONE_D = struct(active = False, elt = find([], 0, 0), x0 = 0, y0 = 0, x = 0, y = 0)

# DragPending: pressed on an element (found in the document as it was
# before this update: doc is defined below)
pending on mouse: (struct(active = True, elt = find(doc, mouse.x, mouse.y), x0 = mouse.x, y0 = mouse.y)
                   if find(doc, mouse.x, mouse.y).id else NONE_P) if mouse.kind == "down" else (NONE_P if mouse.kind == "up" else None)
p : pending ?? NONE_P

# Dragging: started once the mouse has moved THRESHOLD from where it was
# pressed; the drop, on mouse-up, moves the element where it was dragged
# to (dragging as it was before the mouse-up: a forward reference)
drop on mouse: moved((dragging ?? NONE_D).elt, (dragging ?? NONE_D).x - (dragging ?? NONE_D).x0, (dragging ?? NONE_D).y - (dragging ?? NONE_D).y0) if mouse.kind == "up" and (dragging ?? NONE_D).active else None

def follow(d, p, m):
    if m.kind == "up":
        return NONE_D
    if m.kind != "move":
        return None
    if d.active:
        return struct(active = True, elt = d.elt, x0 = d.x0, y0 = d.y0, x = m.x, y = m.y)
    if p.active and abs(m.x - p.x0) + abs(m.y - p.y0) >= THRESHOLD:
        return struct(active = True, elt = p.elt, x0 = p.x0, y0 = p.y0, x = m.x, y = m.y)
    return None

dragging on mouse: follow(dragging if dragging else NONE_D, p, mouse) ?? None
d : dragging ?? NONE_D

# the document: the drop moves its element
document on drop: [drop if e.id == drop.id else e for e in (document if document else DOC)]
doc : document ?? DOC

# DrawFloating: the element under the mouse while dragging
floating : moved(d.elt, d.x - d.x0, d.y - d.y0) if d.active else NONE_P.elt

phase : "dragging" if d.active else "pending" if p.active else "idle"
print("doc:", ["%s@%d,%d" % (e.id, e.x, e.y) for e in doc], "| phase:", phase, "| floating:", "%s@%d,%d" % (floating.id, floating.x, floating.y) if floating.id else "-")
