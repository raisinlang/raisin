# A gRPC server that is a client too: shop.Shop/Place (shop.proto), which
# asks shop.Prices/Quote (prices.star) the price of the order's first item
# before it answers. EXTENSIONS.md, "gRPC".
#
#   bin/starserve --addr=none --descriptor_set=examples/grpc/shop.binpb \
#       --grpc=localhost:50062 --grpc_target=shop.Prices=localhost:50061 \
#       examples/grpc/shop.star
#
# A request (a member of Place_request) makes a call (a member of
# Quote_call, which keeps what the answer will need: the fields that the
# PriceRequest hasn't aren't sent, but come back in the reply); the reply
# (a member of Quote_reply) makes the answer, a member of Place_response,
# reading nothing else, so that it is made once, when the reply comes.
# All three have the request's key (each says so: `id id: ...`), which is
# how the answer is found.

def total(items):
    n = 0
    for i in items:
        n += i.qty
    return n

a Quote_call:
    id id: Place_request.id          # the call's key is the request's
    sku: Place_request.items[0].sku
    customer: Place_request.customer
    qty: total(Place_request.items)
    skus: [i.sku for i in Place_request.items]

a Place_response:
    id id: Quote_reply.Quote_call_id # the order's id (OrderReply.id): its request's key, which the call carries
    status: "%s: %d at %s" % (Quote_reply.customer, Quote_reply.qty, Quote_reply.price)
    total_qty: Quote_reply.qty
    skus: Quote_reply.skus
_serve_sync : ""
print("%serve", "Quote_call", repr(Quote_call))
print("%serve", "Quote_call_error", repr(Quote_call_error))
print("%serve", "Place_response", repr(Place_response))
print("%serve", "Place_response_error", repr(Place_response_error))
print("%serve", "Quote_reply", repr(Quote_reply))
print("%serve", "Quote_reply_error", repr(Quote_reply_error))
print("%serve", "Place_request", repr(Place_request))
print("%serve", "Place_request_error", repr(Place_request_error))
print("%serve", "sync", _serve_sync)
