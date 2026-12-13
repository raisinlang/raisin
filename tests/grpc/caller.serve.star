# tests/grpc.sh's client: each form posted makes a call of shop.Shop/Place
# (examples/grpc/shop.star) or shop.Prices/Quote (prices.star), and
# index.html shows the replies and failures, in order.
an order:
    customer: "ann"
    sku: "apple"
    qty: 1
    n: 1          # how many items of it

a Place_call:
    customer: order.customer
    side: "BUY"
    items: [struct(sku = order.sku, qty = order.qty)] * order.n
    notes: [struct(key = "n", value = str(order.n))]
    new: True        # each one makes a call

an ask:
    sku: "apple"

a Quote_call:
    sku: ask.sku
    asked: "yes"     # not the request's: it comes back in the reply
    new: True        # each one makes a call

a reply:
    text: "Place %d: %s (%d; %s)" % (Place_reply.Place_call_id, Place_reply.status, Place_reply.total_qty, ", ".join(Place_reply.skus))

a quote:
    text: "Quote %d: %s %s (asked: %s)" % (Quote_reply.Quote_call_id, Quote_reply.sku, Quote_reply.price, Quote_reply.asked)

a failure:
    text: "Place %d failed: %s: %s (customer %s)" % (Place_failure.Place_call_id, Place_failure.code, Place_failure.message, Place_failure.customer)
_serve_sync : ""
print("%serve", "order", repr(order))
print("%serve", "order_error", repr(order_error))
print("%serve", "Place_call", repr(Place_call))
print("%serve", "Place_call_error", repr(Place_call_error))
print("%serve", "ask", repr(ask))
print("%serve", "ask_error", repr(ask_error))
print("%serve", "Quote_call", repr(Quote_call))
print("%serve", "Quote_call_error", repr(Quote_call_error))
print("%serve", "reply", repr(reply))
print("%serve", "reply_error", repr(reply_error))
print("%serve", "quote", repr(quote))
print("%serve", "quote_error", repr(quote_error))
print("%serve", "failure", repr(failure))
print("%serve", "failure_error", repr(failure_error))
print("%serve", "Quote_reply", repr(Quote_reply))
print("%serve", "Quote_reply_error", repr(Quote_reply_error))
print("%serve", "Place_reply", repr(Place_reply))
print("%serve", "Place_reply_error", repr(Place_reply_error))
print("%serve", "Place_failure", repr(Place_failure))
print("%serve", "Place_failure_error", repr(Place_failure_error))
print("%serve", "sync", _serve_sync)
