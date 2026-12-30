// exchange.mjs — places orders with servers of the exchange
// (examples/exchange) for tools/groups/trial.mjs:
//
//   node tools/grpc/exchange.mjs ADDR,... PREFIX WORKERS SECONDS WAIT SYMBOL,... STEP
//
// Each worker has one order under way at a time: a sell, and then a buy that
// takes it. Worker w trades in the symbols w, w + STEP, w + 2 STEP, ... of the
// list, so that all of them are of one group if the list is made so. It sends to each
// server in turn. An order that is refused with UNAVAILABLE, or not answered in WAIT
// seconds, may have been taken: the next one has another number. Its server gets no
// more from that worker for a second, while there are others.
//
// Prints a line for each order: its number (PREFIX-worker-n), when its answer
// came, in ms since the start, how long that took, and "ok" or why it was refused.
import { Client, newOrder } from "./client.mjs";

const [addrs, prefix, workers, seconds, wait, list, step] = process.argv.slice(2);
if (process.argv.length !== 9 || [workers, seconds, wait, step].some((n) => !(Number(n) > 0))) {
  console.error("usage: node tools/grpc/exchange.mjs ADDR,... PREFIX WORKERS SECONDS WAIT SYMBOL,... STEP");
  process.exit(2);
}
const symbols = list.split(",");
const clients = addrs.split(",").map((a) => new Client(a));
const began = performance.now();
const now = () => performance.now() - began;
const out = [];
let status = 0;
await Promise.all(Array.from({ length: Number(workers) }, async (_, w) => {
  let at = w;
  const away = clients.map(() => 0); // until when each server is left out
  for (let k = 0; now() < seconds * 1000 && status === 0; k++) {
    const id = `${prefix}-${w}-${k}`;
    const start = now();
    for (const _ of clients) if (start > away[++at % clients.length]) break;
    const to = at % clients.length;
    const said = await clients[to].call("/fix.Exchange/Enter", newOrder(`C${w}`, id, symbols[(w + step * (k >> 1)) % symbols.length], k % 2 === 0, 10, 9.5), wait * 1000).then(() => "ok", (e) => e);
    out.push(`${id} ${now().toFixed(1)} ${(now() - start).toFixed(1)} ${said.code ?? said}\n`);
    if (said === "ok") continue;
    if (!["Unavailable", "DeadlineExceeded"].includes(said.code)) {
      console.error(`${id}: ${said.message}`);
      status = 1;
    }
    away[to] = now() + 1000;
    await new Promise((r) => setTimeout(r, 20));
  }
}));
process.stdout.write(out.join(""), () => process.exit(status));
