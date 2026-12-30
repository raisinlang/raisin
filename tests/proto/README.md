# Protocol buffer schemas for the proto tests

The proto module (lib/proto.ray)
finds .proto files in a descriptor pool: a binary FileDescriptorSet, given
to the compiler as `--descriptor_set=FILE`.
tests/compile_one.sh passes `tests/proto/test.binpb`, for every test.

- `p3.proto`: proto3 (implicit presence, `optional`, packed repeated
  fields, maps, oneofs, nested types, an open enum).
- `p2.proto`: proto2 (required fields, explicit defaults, a group,
  extensions at file and message scope, an enum alias).
- `editions.proto`: starlark-go's own starlark/testdata/proto/test.proto
  (edition 2023).
- `features.proto`: editions features (implicit presence by default,
  field-level overrides, expanded repeated fields, a closed enum, delimited
  encoding, LEGACY_REQUIRED).

`test.binpb` is checked in, so running the tests needs no protoc. After
changing a schema, regenerate it (p2.proto comes in as an import of p3.proto):

    protoc --include_imports -I tests/proto --descriptor_set_out=tests/proto/test.binpb \
        p3.proto editions.proto features.proto

(Or `python3 -m grpc_tools.protoc ...`, of the package grpcio-tools.)
