# A field template reading an implicit relation (new: filled by standard
# input, its fields unknown when compiling) lists its fields.

replace_request : struct(clordid = "", quantity = 0)

replace:
    clordid: replace_request.clordid
    quantity: replace_request.quantity

an order on new:
    *f in clordid, quantity: replace.f if replace.clordid != "" else new.f
    price: new.price

print(order)
