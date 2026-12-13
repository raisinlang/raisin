# A gRPC server: shop.Prices/Quote (shop.proto), answered in the update
# that the request makes. EXTENSIONS.md, "gRPC".
#
#   bin/starserve --addr=none --descriptor_set=examples/grpc/shop.binpb \
#       --grpc=localhost:50061 examples/grpc/prices.star
#
# Each request is a new member of Quote_request (a struct of the
# PriceRequest's fields); the answer is the member of Quote_response that
# it makes (a struct of the PriceReply's fields).

PRICES = {"apple": 0.5, "pear": 0.75, "plum": 1.25}

a Quote_response:
    id Quote_request_id: Quote_request.id   # the request it answers
    sku: Quote_request.sku
    price: PRICES.get(Quote_request.sku, 1.0)
_serve_sync : ""
print("%serve", "Quote_response", repr(Quote_response))
print("%serve", "Quote_response_error", repr(Quote_response_error))
print("%serve", "Quote_request", repr(Quote_request))
print("%serve", "Quote_request_error", repr(Quote_request_error))
print("%serve", "sync", _serve_sync)
