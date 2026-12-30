// health.mjs — asks a gRPC server for its health, as a load balancer does
// (grpc.health.v1.Health), for tests/grpc_stop.sh:
//
//   node tools/grpc/health.mjs ADDR [SERVICE]           prints the status (SERVING, ...) or the error's code
//   node tools/grpc/health.mjs --watch ADDR [SERVICE]   prints each, until the server ends it
import { Client, field, fields } from "./client.mjs";

const args = process.argv.slice(2);
const watch = args[0] === "--watch";
const [addr, service = ""] = watch ? args.slice(1) : args;
const client = new Client(addr), message = service ? field(1, service) : Buffer.alloc(0);
const status = (m) => ["UNKNOWN", "SERVING", "NOT_SERVING", "SERVICE_UNKNOWN"][fields(m)[1] ?? 0];
if (watch) {
  const { over } = client.stream("/grpc.health.v1.Health/Watch", message, (m) => console.log(status(m)), 60000);
  console.log("ended:", (await over).code);
} else {
  console.log(await client.call("/grpc.health.v1.Health/Check", message).then(status, (e) => e.code));
}
process.exitCode = 0;
client.close();
