// client.mjs — a gRPC client of a few lines on Node's own HTTP/2, for tests and
// trials: messages are bytes, which field() and fields() make and read.
import http2 from "node:http2";

const CODES = ["OK", "Canceled", "Unknown", "InvalidArgument", "DeadlineExceeded", "NotFound", "AlreadyExists", "PermissionDenied",
  "ResourceExhausted", "FailedPrecondition", "Aborted", "OutOfRange", "Unimplemented", "Internal", "Unavailable", "DataLoss", "Unauthenticated"];

/** A call that failed: code is one of CODES. */
export class Refused extends Error {
  constructor(code, text) {
    super(`${code}: ${text}`);
    this.code = code;
  }
}

export class Client {
  /** addr: HOST:PORT. It connects at the first call, and again after the connection was lost. */
  constructor(addr) {
    this.addr = addr;
    this.session = null;
  }
  open() {
    if (this.session) return this.session;
    const s = http2.connect(`http://${this.addr}`);
    const over = () => { if (this.session === s) this.session = null; };
    for (const e of ["goaway", "error", "close"]) s.on(e, over);
    return (this.session = s);
  }
  /** Calls method ("/shop.Shop/Place") with message in, for so many ms at most: a promise of the reply's bytes, or Refused. */
  call(method, message, ms = 60000) {
    return new Promise((done, not) => {
      let reply = null;
      const { over } = this.stream(method, message, (m) => (reply = m), ms);
      over.then((e) => (e.code === "OK" && reply ? done(reply) : not(e)));
    });
  }
  /** ... each message that comes goes to got(bytes). {taken, over, close()}: promises of when the server answered with headers, and of the Refused at the end (code OK, if all went well). */
  stream(method, message, got, ms = 0) {
    let close, taken;
    const isTaken = new Promise((r) => (taken = r));
    const over = new Promise((done) => {
      const end = (code, text) => {
        clearTimeout(timer);
        taken();
        done(new Refused(code, text));
      };
      const timer = ms ? setTimeout(() => (end("DeadlineExceeded", `no answer in ${ms} ms`), stream.close(http2.constants.NGHTTP2_CANCEL)), ms) : undefined;
      const stream = this.open().request({ ":method": "POST", ":path": method, "content-type": "application/grpc", te: "trailers", ...(ms ? { "grpc-timeout": `${Math.ceil(ms)}m` } : {}) });
      close = () => stream.close(http2.constants.NGHTTP2_CANCEL);
      let rest = Buffer.alloc(0), status = null;
      const said = (h) => { if (h["grpc-status"] !== undefined) status = [CODES[h["grpc-status"]], decodeURIComponent(h["grpc-message"] ?? "")]; };
      stream.on("response", (h) => (said(h), taken()));
      stream.on("trailers", said);
      stream.on("data", (d) => {
        rest = rest.length ? Buffer.concat([rest, d]) : d;
        while (rest.length >= 5 && rest.length >= 5 + rest.readUInt32BE(1)) {
          const n = 5 + rest.readUInt32BE(1);
          got(rest.subarray(5, n));
          rest = rest.subarray(n);
        }
      });
      stream.on("error", () => {});
      stream.on("close", () => (status ? end(...status) : end("Unavailable", "the connection was lost")));
      const head = Buffer.alloc(5);
      head.writeUInt32BE(message.length, 1);
      stream.end(Buffer.concat([head, message]));
    });
    return { taken: isTaken, over, close };
  }
  close() {
    this.session?.close();
  }
}

// ---- messages

function varint(n) {
  const out = [];
  for (n = BigInt(n); n > 127n; n >>= 7n) out.push(Number(n & 127n) | 128);
  return Buffer.from([...out, Number(n)]);
}

/** Field number n of a message, as its bytes: text or a message, an integer, or {double}. */
export function field(n, v) {
  if (typeof v === "number") return Buffer.concat([varint(n << 3), varint(v)]);
  if (v.double !== undefined) {
    const b = Buffer.alloc(8);
    b.writeDoubleLE(v.double);
    return Buffer.concat([varint((n << 3) | 1), b]);
  }
  const b = Buffer.from(v);
  return Buffer.concat([varint((n << 3) | 2), varint(b.length), b]);
}

/** The fields of a message: number -> the last one's bytes, or its value (an integer). */
export function fields(m) {
  const out = {};
  let at = 0;
  const uint = () => {
    let v = 0n;
    for (let s = 0n; ; s += 7n) {
      const b = m[at++];
      v |= BigInt(b & 127) << s;
      if (b < 128) return Number(v);
    }
  };
  while (at < m.length) {
    const tag = uint(), n = tag >>> 3, kind = tag & 7;
    if (kind === 0) out[n] = uint();
    else {
      const len = kind === 1 ? 8 : kind === 5 ? 4 : uint();
      out[n] = m.subarray(at, at + len);
      at += len;
    }
  }
  return out;
}

/** A NewOrderSingle (examples/exchange/fix.proto): a limit order. */
export const newOrder = (client, id, symbol, sell, qty, price) => Buffer.concat([field(49, client), field(11, id), field(55, symbol), field(54, sell ? 2 : 1),
  field(60, "20261223-21:30:00"), field(38, qty), field(40, 2), field(44, { double: price })]);
