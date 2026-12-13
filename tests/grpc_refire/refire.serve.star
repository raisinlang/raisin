# tests/grpc_refire.sh's client: a Quote_call made from an incoming event
# (ask, a form) that also reads state (note, another form). Changing the
# state alone must not call Quote again: nothing new came in.
an ask:
    sku: "apple"

note: "none"

a Quote_call:
    id id: ask.id    # one call per ask: a change of note recomputes it
    sku: ask.sku
    note: note       # not the request's: it comes back in the reply

a quote:
    text: "Quote %d: %s %s (note: %s)" % (Quote_reply.Quote_call_id, Quote_reply.sku, Quote_reply.price, Quote_reply.note)
_serve_sync : ""
print("%serve", "ask", repr(ask))
print("%serve", "ask_error", repr(ask_error))
print("%serve", "note", repr(note))
print("%serve", "Quote_call", repr(Quote_call))
print("%serve", "Quote_call_error", repr(Quote_call_error))
print("%serve", "quote", repr(quote))
print("%serve", "quote_error", repr(quote_error))
print("%serve", "Quote_reply", repr(Quote_reply))
print("%serve", "Quote_reply_error", repr(Quote_reply_error))
print("%serve", "sync", _serve_sync)
