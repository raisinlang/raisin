# frp: 2.6 direct
# gamechat (listing 2.4): two buttons with canned messages, merged into
# the text field: sOnegai.orElse(sThanks). A definition with triggers
# fires on either button (every click, even of the same button again),
# and when both fire in one transaction it sees both: here, as orElse,
# the left one wins.
onegai:
    clicked: True
thanks:
    clicked: True
canned on onegai, thanks: "Onegai shimasu" if onegai ?? False else "Thank you"
print("text:", repr(canned ?? ""))
