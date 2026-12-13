# frp: 2.7 direct
# redgreen (listing 2.5): Red and Green buttons, mapped to "red" and
# "green", merged, and held: color = sRed.orElse(sGreen).hold("").
#
# A definition with triggers is the map and the merge at once: `color on
# red, green` fires on either button, and a trigger that didn't fire
# reads as None (so `red ?? False` tells which). It holds its value
# between events, and `?? ""` is hold's initial value.
red:
    clicked: True
green:
    clicked: True
color on red, green: "red" if red ?? False else "green"
print("label:", repr(color ?? ""))
