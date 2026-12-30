// timing.mjs — times orders of the exchange (examples/exchange) over
// gRPC, one at a time, for tools/exchange_times.mjs:
//
//   node tools/grpc/timing.mjs ADDR BOOK ORDERS [GAP]
//
// It asks for ANN's reports (a stream, read until the end), puts BOOK orders
// in the book (ANN buys below 9, BOB sells above 11: none trades), then
// places 3 × ORDERS more: trades to warm up (BOB sells 1 at 8.5, which ANN's
// best buy takes), rests (ANN buys 1 below 6, which stays) and trades again.
// Prints a line for each order, as the server answers them, in order: what
// it was (fill, warm, rest, trade) and how long its answer took, in ms.
// GAP: so many ms between a timed order's answer and the next (default 0):
// each comes to a server that is done with the one before.
import { Client, field, newOrder } from "./client.mjs";

const [addr, book, orders, gap = 0] = process.argv.slice(2);
if (!(Number(book) >= 0 && Number(orders) > 0 && Number(gap) >= 0)) {
  console.error("usage: node tools/grpc/timing.mjs ADDR BOOK ORDERS [GAP]");
  process.exit(2);
}
const client = new Client(addr);
// ANN's reports, as a client of the exchange would read them
await client.stream("/fix.Exchange/Reports", field(49, "ANN"), () => {}).taken;
const out = [];
async function place(what, who, sell, qty, price) {
  const message = newOrder(who, `O${out.length + 1}`, "ACME", sell, qty, price);
  const start = performance.now();
  try {
    await client.call("/fix.Exchange/Enter", message, 30000);
  } catch (e) {
    console.error(`timing: order ${out.length + 1} (${what}): ${e.message}`);
    process.exit(1);
  }
  out.push(`${what} ${(performance.now() - start).toFixed(3)}\n`);
  if (gap > 0 && (what === "rest" || what === "trade")) await new Promise((r) => setTimeout(r, gap));
}
for (let i = 0; i < book; i++) {
  if (i % 2) await place("fill", "ANN", false, 1000000, 9 - (i % 100) / 1000);
  else await place("fill", "BOB", true, 1000000, 11 + (i % 100) / 1000);
}
for (let i = 0; i < orders; i++) await place("warm", "BOB", true, 1, 8.5);
for (let i = 0; i < orders; i++) await place("rest", "ANN", false, 1, 5 + Math.round(Math.random() * 100) / 100);
for (let i = 0; i < orders; i++) await place("trade", "BOB", true, 1, 8.5);
process.stdout.write(out.join(""), () => process.exit(0));
