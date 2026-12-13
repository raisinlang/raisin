# tests/serve.sh: a program whose input is typed by its form (index.html):
# `item` is an implicit relation, item.name a str, item.qty an int,
# item.price a float or None (the input isn't required) and item.gift a
# bool (a checkbox: False when it isn't checked).

an entry:
    id id: item.id
    name: item.name
    qty: item.qty
    price: item.price ?? -1.0
    gift: item.gift
    at: item.time
_serve_sync : ""
print("%serve", "entry", repr(entry))
print("%serve", "entry_error", repr(entry_error))
print("%serve", "item", repr(item))
print("%serve", "item_error", repr(item_error))
print("%serve", "sync", _serve_sync)
