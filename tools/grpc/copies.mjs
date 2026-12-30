// copies.mjs — places orders with the copies of a server of shop.Shop/Place
// (tests/copies/ledger.ray) while tests/copies.mjs stops them:
//
//   node tools/grpc/copies.mjs ADDR,... PREFIX WORKERS SECONDS [WAIT]
//
// Each worker sends one order after another, each with a customer of its own,
// PREFIX-worker-number. One refused with UNAVAILABLE, or not answered in WAIT
// seconds (3), is sent again, to the next copy, until it is answered. Prints
// each answer, "customer: status", and then, on stderr, how many there were,
// how many times one was sent again, how long the longest took, and within
// what time half of them, and 99 of 100, were answered. (tools/copies/trial.mjs
// uses it too.)
import { Client, field, fields } from "./client.mjs";

const [addrs, prefix, workers, seconds, wait = 3] = process.argv.slice(2);
const clients = addrs.split(",").map((a) => new Client(a));
const end = Date.now() + seconds * 1000;
const took = [];
let refused = 0, out = [];
const flush = setInterval(() => (process.stdout.write(out.join("")), (out = [])), 50);

await Promise.all(Array.from({ length: Number(workers) }, async (_, w) => {
  let at = w % clients.length;
  for (let k = 0; Date.now() < end; k++) {
    const customer = `${prefix}-${w}-${k}`;
    const start = performance.now();
    for (;;) {
      try {
        const reply = await clients[at].call("/shop.Shop/Place", field(1, customer), wait * 1000);
        out.push(`${customer}: ${fields(reply)[2] ?? ""}\n`);
        took.push(performance.now() - start);
        break;
      } catch (e) {
        if (!["Unavailable", "DeadlineExceeded"].includes(e.code) || performance.now() - start > 20000) {
          console.error(`${customer}: ${e.message}`);
          process.exit(1);
        }
        refused++;
        at = (at + 1) % clients.length;
        if (at === w % clients.length) await new Promise((r) => setTimeout(r, 20));
      }
    }
  }
}));
clearInterval(flush);
took.sort((a, b) => a - b);
const ms = (of100) => (took.length ? took[Math.floor(((took.length - 1) * of100) / 100)] : 0);
process.stdout.write(out.join(""), () => {
  console.error(`${took.length} answers, ${refused} sent again, the longest after ${ms(100).toFixed(0)} ms (half within ${ms(50).toFixed(1)} ms, 99% within ${ms(99).toFixed(1)} ms)`);
  process.exit(0);
});
