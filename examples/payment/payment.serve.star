# Payments, made with one of two forms (EXTENSIONS.md, "Serving reactive
# programs"):
#
#     bin/starserve examples/payment/payment.star    # then open http://localhost:8080/
#
# card.html posts to /card, bank.html to /bank: two implicit relations
# (nothing here defines them), typed by their forms (node host/typecheck.mjs
# --forms=examples/payment examples/payment/payment.star):
#
#     card: list[struct[id: int, amount: float, number: str, time: str]]
#     bank: list[struct[id: int, amount: float, iban: str, reference: str, time: str]]
#
# A payment is made by either. The field template *field is a field for
# each field the two have in common (amount, time: the forms say which),
# the one of the relation that fired: one that didn't reads as None
# ("Triggers"). Its own id, as card's and bank's both count from 1.
#
# index.html shows the form that `method` names: `<div $if="method"
# $else="card.html bank.html"/>` includes card.html when it is "card",
# bank.html when it is "bank" (template/README.md, "$if with
# alternatives"). The buttons above it post to /method.

method : "card"    # which form the page shows (one for everyone)

a payment on card, bank:
    id id: ("card-%d" % card.id) ?? ("bank-%d" % bank.id)
    *field in amount, time: card.field ?? bank.field
    account: card.number ?? bank.iban
    reference: bank.reference ?? "-"
_serve_sync : ""
print("%serve", "method", repr(method))
print("%serve", "payment", repr(payment))
print("%serve", "payment_error", repr(payment_error))
print("%serve", "bank", repr(bank))
print("%serve", "bank_error", repr(bank_error))
print("%serve", "card", repr(card))
print("%serve", "card_error", repr(card_error))
print("%serve", "sync", _serve_sync)
