# frp: 2.6.1 direct
# Simultaneous events (2.6.1): one click on the octagon, while the
# triangle is selected, gives two events in one transaction, a deselect
# and a select, both derived from the click. Sodium's merge takes a
# function that combines simultaneous events, s1.merge(s2, f), so
# nothing is lost (orElse is merge with f = (l, r) -> l).
#
# Here the deselect and the select are definitions with triggers (the
# click), and the merge is one too, `changes on deselect, select`: every
# event that fired in the update is present (one that didn't reads as
# None), so both are kept, combined as Sodium's function would (here
# into a list). The deselect reads the selection as it was before the
# click: `selected` is defined below, a forward reference.
click : ""                    # what was clicked ("" for empty space)

deselect on click: selected if selected else None   # (selected: below, before this click)
select on click: click if click else None
changes on deselect, select: [c for c in [("deselect", deselect ?? ""), ("select", select ?? "")] if c[1]]
print("changes:", changes ?? [])

selected : click              # the selection is the last thing clicked
