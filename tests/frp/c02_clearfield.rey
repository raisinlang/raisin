# frp: 2.1 direct
# clearfield (listing 2.1): a text field and a Clear button; Sodium maps
# the button's click stream to a stream of "" (sClearIt =
# clear.sClicked.map(u -> "")) and feeds it to the field, whose text is
# what the user types or the last clear.
#
# There are no streams, but a definition with a trigger is an event: it
# fires (counts as changed) each time its trigger does, even with the same
# value. So the map is `cleared on clear: ""`, and the field's text the
# merge of typing and clearing. naive, a plain definition, shows what
# that fixes: a computed variable counts as changed only if its value
# differs, so mapping each click to "" was no event at all (naive never
# clears).
typed : "Hello"               # the user's typing (each edit an event)
clear:                        # the Clear button
    clicked: True

naive_cleared : "" if clear.clicked else ""
naive : typed ?? naive_cleared
print("naive:", repr(naive))

cleared on clear: ""          # sClearIt
text : typed ?? cleared       # STextField's text: typing or clearing
print("text:", repr(text))
