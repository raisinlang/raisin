# frp: 5.3 direct
# Lack of compositionality illustrated (5.3): the drawing program's
# cursor (arrow while anything is selected, else crosshair), kept from
# selection and deselection events. One click on the octagon, while the
# triangle is selected, gives a deselect and a select in one
# transaction. Sodium keeps both, in an order chosen locally:
# sSelected.merge(sDeselected, (s, d) -> s.append(d)).
#
# Here the select and the deselect are definitions with triggers (the
# click), the deselect reading the selection as it was before the click
# (a forward reference to `selected`, below), and the set of selected
# items a fold triggered by both: in a transaction where both fire, it
# sees both, and applies them in the order it chooses (selections first,
# as the book's append). There's no flicker either (observers run once
# per transaction).
click : ""

deselect on click: selected if selected else None   # (selected: below, before this click)
select on click: click if click else None

def apply(items, sel, desel):
    if sel:
        items = sorted(set(items + [sel]))
    return [i for i in items if i != desel]

items on select, deselect: apply(items if items else [], select ?? "", deselect ?? "")
shown : items ?? []
print("selected:", shown, "| cursor:", "arrow" if shown else "crosshair")

selected : click
