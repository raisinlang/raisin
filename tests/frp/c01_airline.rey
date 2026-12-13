# frp: 1.12 direct
# Flight booking (listing 1.2, airline1): OK is enabled while departure <=
# return. Sodium: valid = dep.date.lift(ret.date, (d, r) -> d <= r). Here a
# lone definition reading two lone variables is a lift; dates are
# "YYYY-MM-DD" strings, which compare in date order.
dep : "2026-09-01"
ret : "2026-08-15"
valid : dep <= ret
print("ok enabled:", valid)
