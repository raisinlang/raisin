# error: new's fields aren't known when compiling (it isn't a reactive variable: an implicit relation, or a global): list the template's fields
replace:
    clordid: "r1"
    quantity: 20
    acked: True
an order:
    *f: replace.f if replace.acked else new.f
