//! HTTP/1.1 for serve.zig: takes connections, a thread for each, reads whole
//! requests and writes whole answers. What it doesn't know it refuses, rather
//! than guess: a proxy in front may have read the request in another way.
const std = @import("std");
const files = @import("files.zig");
const c = std.c;

const Allocator = std.mem.Allocator;
const gpa = std.heap.c_allocator;
const eqlNoCase = std.ascii.eqlIgnoreCase;

const HEAD_BYTES = 64 << 10;
const BODY_BYTES = 1 << 20;
const CONNECTIONS = 1024; // that are answered at the same time
const HEAD_SECONDS = 10; // (one that never finishes its request holds nothing)
const BODY_SECONDS = 60;
const IDLE_SECONDS = 120;
const WRITE_SECONDS = 60;

pub const Header = struct { name: []const u8, value: []const u8 };

pub const Request = struct {
    method: []const u8,
    path: []const u8, // decoded
    query: []const u8 = "",
    target: []const u8 = "", // both, as they came
    headers: []const Header,
    body: []const u8 = "",
    keep: bool = true, // may another come on this connection?

    /// The first one's value.
    pub fn header(r: *const Request, name: []const u8) ?[]const u8 {
        for (r.headers) |h| if (eqlNoCase(h.name, name)) return h.value;
        return null;
    }
};

pub const Answer = struct {
    status: u16 = 200,
    headers: []const Header = &.{}, // but Date and Content-Length
    body: []const u8 = "",

    /// A plain text.
    pub fn text(a: Allocator, status: u16, words: []const u8) !Answer {
        return .{ .status = status, .headers = &PLAIN, .body = try std.mem.concat(a, u8, &.{ words, "\n" }) };
    }
    const PLAIN = [_]Header{ .{ .name = "Content-Type", .value = "text/plain; charset=utf-8" }, .{ .name = "X-Content-Type-Options", .value = "nosniff" } };
};

/// Who answers. Called by many threads.
pub const Handler = struct {
    answer: *const fn (*Handler, Allocator, *const Request) anyerror!Answer,
};

/// Has a server take nothing new for a while, without a connection refused: those
/// that come wait in the system's queue, also for another program in this process
/// (serve.zig's become).
pub const Bell = struct {
    fds: [2]c.fd_t = .{ -1, -1 },
    rings: std.atomic.Value(bool) = .init(false),
    still: std.atomic.Value(bool) = .init(false), // did the thread that accepts hear it?

    pub fn init() !Bell {
        var b = Bell{};
        if (c.pipe(&b.fds) != 0) return error.InputOutput;
        for (b.fds) |fd| _ = c.fcntl(fd, c.F.SETFD, @as(c_int, c.FD_CLOEXEC));
        return b;
    }

    /// Returns once nothing more is accepted.
    pub fn ring(b: *Bell) void {
        b.still.store(false, .release);
        b.rings.store(true, .release);
        _ = c.write(b.fds[1], "!", 1);
        for (0..1000) |_| if (!b.still.load(.acquire)) pause(1); // (it takes none while there are too many)
    }

    pub fn end(b: *Bell) void {
        var x: [1]u8 = undefined;
        _ = c.read(b.fds[0], &x, 1);
        b.rings.store(false, .release);
    }

    /// Waits until there is something at fd: false: it rings, or did.
    pub fn accepts(b: *Bell, fd: c.fd_t) bool {
        if (!b.rings.load(.acquire)) {
            var p = [_]c.pollfd{ .{ .fd = fd, .events = c.POLL.IN, .revents = 0 }, .{ .fd = b.fds[0], .events = c.POLL.IN, .revents = 0 } };
            if (c.poll(&p, if (b.fds[0] < 0) 1 else 2, -1) < 0 or p[1].revents == 0) return true;
        }
        b.still.store(true, .release);
        pause(5);
        return false;
    }
};

pub const Server = struct {
    handler: *Handler,
    bell: Bell = .{},
    fd: c.fd_t,
    /// http://HOST:PORT/, or where its socket is
    name: []const u8,
    open: std.atomic.Value(u32) = .init(0), // connections
    busy: std.atomic.Value(u32) = .init(0), // those with a request that isn't answered yet
    closing: std.atomic.Value(bool) = .init(false),

    /// addr: HOST:PORT, :PORT or unix:PATH. error.Failed: why.
    pub fn listen(a: Allocator, addr: []const u8, handler: *Handler, why: *[]const u8) !Server {
        if (std.mem.startsWith(u8, addr, "unix:")) {
            const path = addr["unix:".len..];
            var at: c.sockaddr.un = .{ .path = @splat(0) };
            if (path.len == 0 or path.len >= at.path.len) return refuse(a, why, "{s}: not a path for a socket", .{addr});
            @memcpy(at.path[0..path.len], path);
            // (one that a server before left)
            if (files.stat(path)) |st| if (st.kind == .unix_domain_socket) files.remove(path);
            const fd = try begin(a, addr, c.AF.UNIX, @ptrCast(&at), @sizeOf(c.sockaddr.un), why);
            _ = c.chmod(try a.dupeSentinel(u8, path, 0), 0o660);
            return .{ .handler = handler, .fd = fd, .name = try a.dupe(u8, addr) };
        }
        const colon = std.mem.lastIndexOfScalar(u8, addr, ':') orelse return refuse(a, why, "{s}: want HOST:PORT, unix:PATH or none", .{addr});
        const host = std.mem.trim(u8, addr[0..colon], "[]");
        _ = std.fmt.parseInt(u16, addr[colon + 1 ..], 10) catch return refuse(a, why, "{s}: not a port", .{addr});
        var hints = std.mem.zeroes(c.addrinfo);
        hints.family = if (host.len == 0) c.AF.INET6 else c.AF.UNSPEC;
        hints.socktype = c.SOCK.STREAM;
        hints.flags = .{ .PASSIVE = true };
        var found: ?*c.addrinfo = null;
        const hostz = try a.dupeSentinel(u8, host, 0);
        const portz = try a.dupeSentinel(u8, addr[colon + 1 ..], 0);
        var got = c.getaddrinfo(if (host.len == 0) null else hostz, portz, &hints, &found);
        if (@backingInt(got) != 0 and host.len == 0) {
            hints.family = c.AF.INET;
            got = c.getaddrinfo(null, portz, &hints, &found);
        }
        if (@backingInt(got) != 0 or found == null) return refuse(a, why, "{s}: no such host", .{addr});
        defer c.freeaddrinfo(found.?);
        // (IPv4 first, as localhost usually is meant)
        var it = found;
        while (it) |x| : (it = x.next) if (x.family == c.AF.INET) break;
        const x = it orelse found.?;
        const fd = try begin(a, addr, @intCast(x.family), x.addr.?, x.addrlen, why);
        var own: c.sockaddr.storage = undefined;
        var len: c.socklen_t = @sizeOf(c.sockaddr.storage);
        _ = c.getsockname(fd, @ptrCast(&own), &len);
        const port = std.mem.bigToNative(u16, @as(*const c.sockaddr.in, @ptrCast(&own)).port); // (the same place for IPv6)
        const shown = if (host.len == 0) "[::]" else if (x.family == c.AF.INET) blk: {
            const b: [4]u8 = @bitCast(@as(*const c.sockaddr.in, @ptrCast(&own)).addr);
            break :blk try std.fmt.allocPrint(a, "{d}.{d}.{d}.{d}", .{ b[0], b[1], b[2], b[3] });
        } else try std.fmt.allocPrint(a, "[{s}]", .{host});
        return .{ .handler = handler, .fd = fd, .name = try std.fmt.allocPrint(a, "http://{s}:{d}/", .{ shown, port }) };
    }

    fn refuse(a: Allocator, why: *[]const u8, comptime f: []const u8, args: anytype) error{ Failed, OutOfMemory } {
        why.* = try std.fmt.allocPrint(a, "can't listen on " ++ f, args);
        return error.Failed;
    }

    fn begin(a: Allocator, addr: []const u8, family: c_uint, at: *const c.sockaddr, len: c.socklen_t, why: *[]const u8) !c.fd_t {
        const fd = c.socket(family, c.SOCK.STREAM, 0);
        if (fd < 0) return refuse(a, why, "{s}: {s}", .{ addr, @tagName(c.errno(fd)) });
        _ = c.fcntl(fd, c.F.SETFD, @as(c_int, c.FD_CLOEXEC));
        const on: c_int = 1;
        _ = c.setsockopt(fd, c.SOL.SOCKET, c.SO.REUSEADDR, &on, @sizeOf(c_int));
        for ([_]c_int{ c.bind(fd, at, len), c.listen(fd, 1024) }) |r| if (r != 0) {
            const e = c.errno(r);
            _ = c.close(fd);
            return refuse(a, why, "{s}: {s}", .{ addr, if (e == .ADDRINUSE) "address already in use" else if (e == .ACCES) "permission denied" else @tagName(e) });
        };
        return fd;
    }

    /// One that listens already: it was given to this program.
    pub fn has(fd: c.fd_t, name: []const u8, handler: *Handler) Server {
        _ = c.fcntl(fd, c.F.SETFD, @as(c_int, c.FD_CLOEXEC));
        return .{ .handler = handler, .fd = fd, .name = name };
    }

    /// Takes connections, until close.
    pub fn work(s: *Server) void {
        while (!s.closing.load(.acquire)) {
            if (s.open.load(.monotonic) >= CONNECTIONS) {
                pause(5);
                continue;
            }
            if (!s.bell.accepts(s.fd)) continue;
            const fd = c.accept(s.fd, null, null);
            if (fd < 0) {
                // (too many files open, say: others are closed meanwhile)
                if (c.errno(fd) != .INTR and c.errno(fd) != .CONNABORTED) pause(20);
                continue;
            }
            _ = c.fcntl(fd, c.F.SETFD, @as(c_int, c.FD_CLOEXEC));
            const on: c_int = 1;
            _ = c.setsockopt(fd, c.IPPROTO.TCP, c.TCP.NODELAY, &on, @sizeOf(c_int));
            _ = s.open.fetchAdd(1, .monotonic);
            const t = std.Thread.spawn(.{ .stack_size = 1 << 20 }, connection, .{ s, fd }) catch {
                _ = c.close(fd);
                _ = s.open.fetchSub(1, .monotonic);
                continue;
            };
            t.detach();
        }
    }

    /// No connection is taken any more. Returns once the requests that came
    /// are answered, or after ms.
    pub fn close(s: *Server, ms: u32) void {
        s.closing.store(true, .release);
        _ = c.shutdown(s.fd, c.SHUT.RDWR);
        var left = ms / 5;
        while (left > 0 and s.busy.load(.acquire) > 0) : (left -= 1) pause(5);
        if (std.mem.startsWith(u8, s.name, "unix:")) files.remove(s.name["unix:".len..]);
    }

    /// Takes nothing new until bell.end. Returns once the requests that came are
    /// answered, or after ms. (A connection that waits for another request ends, as any may.)
    pub fn hold(s: *Server, ms: u32) void {
        s.bell.ring();
        var left = ms / 5;
        while (left > 0 and s.busy.load(.acquire) > 0) : (left -= 1) pause(5);
    }

    fn connection(s: *Server, fd: c.fd_t) void {
        defer {
            _ = c.close(fd);
            _ = s.open.fetchSub(1, .monotonic);
        }
        const buf = gpa.alloc(u8, HEAD_BYTES) catch return;
        defer gpa.free(buf);
        var conn = Connection{ .fd = fd, .buf = buf, .bell = s.bell.fds[0] };
        // (nothing of a request came yet)
        var fresh = true;
        var arena: std.heap.ArenaAllocator = .init(gpa);
        defer arena.deinit();
        while (!s.closing.load(.acquire)) {
            _ = arena.reset(.{ .retain_with_limit = 1 << 20 });
            // (with many connections, those that only wait make room)
            const idle: i64 = if (s.open.load(.monotonic) > CONNECTIONS / 2) 5 else IDLE_SECONDS;
            if (conn.from == conn.to) {
                conn.idle = !fresh;
                conn.more(idle) catch return;
                conn.idle = false;
            }
            fresh = false;
            _ = s.busy.fetchAdd(1, .acq_rel);
            defer _ = s.busy.fetchSub(1, .acq_rel);
            if (!(s.one(&conn, arena.allocator()) catch false)) return;
        }
    }

    // Answers a request. false: no other can come.
    fn one(s: *Server, conn: *Connection, a: Allocator) !bool {
        var why: Answer = .{ .status = 400, .body = "" };
        const r = conn.request(a, &why) catch |e| switch (e) {
            error.Refused => {
                try conn.write(a, try .text(a, why.status, why.body), false, false);
                conn.linger();
                return false;
            },
            else => return e,
        };
        const answer = s.handler.answer(s.handler, a, &r) catch |e| try Answer.text(a, 500, files.why(e));
        const keep = r.keep and !s.closing.load(.acquire) and !s.bell.rings.load(.acquire);
        try conn.write(a, answer, std.mem.eql(u8, r.method, "HEAD"), keep);
        return keep;
    }
};

fn pause(ms: u32) void {
    std.Io.sleep(files.io, .fromMilliseconds(ms), .awake) catch {};
}

fn clock() i64 {
    return @intCast(@divFloor(std.Io.Clock.awake.now(files.io).nanoseconds, std.time.ns_per_ms));
}

const Connection = struct {
    fd: c.fd_t,
    buf: []u8,
    from: usize = 0, // what came, and wasn't used
    to: usize = 0,
    bell: c.fd_t = -1,
    idle: bool = false, // had an answer, and nothing since
    since: i64 = 0, // (Near's)

    fn ready(conn: *Connection, events: i16, until: i64) !void {
        while (true) {
            var p = [_]c.pollfd{ .{ .fd = conn.fd, .events = events, .revents = 0 }, .{ .fd = conn.bell, .events = c.POLL.IN, .revents = 0 } };
            const left = until - clock();
            if (left <= 0) return error.Timeout;
            const n = c.poll(&p, if (conn.idle and conn.bell >= 0) 2 else 1, @intCast(left));
            if (n > 0 and p[0].revents == 0) return error.EndOfStream;
            if (n > 0) return;
            if (n < 0 and c.errno(n) != .INTR) return error.InputOutput;
        }
    }

    // Reads what there is.
    fn more(conn: *Connection, seconds: i64) !void {
        return conn.moreUntil(clock() + seconds * 1000);
    }

    fn moreUntil(conn: *Connection, until: i64) !void {
        if (conn.from == conn.to) {
            conn.from = 0;
            conn.to = 0;
        }
        if (conn.to == conn.buf.len) {
            if (conn.from == 0) return error.Full;
            std.mem.copyForwards(u8, conn.buf, conn.buf[conn.from..conn.to]);
            conn.to -= conn.from;
            conn.from = 0;
        }
        while (true) {
            try conn.ready(c.POLL.IN, until);
            const n = c.read(conn.fd, conn.buf[conn.to..].ptr, conn.buf.len - conn.to);
            if (n < 0) switch (c.errno(n)) {
                .INTR, .AGAIN => continue,
                else => return error.InputOutput,
            };
            if (n == 0) return error.EndOfStream;
            conn.to += @intCast(n);
            return;
        }
    }

    fn refuse(why: *Answer, status: u16, words: []const u8) error{Refused} {
        why.* = .{ .status = status, .body = words };
        return error.Refused;
    }

    fn request(conn: *Connection, a: Allocator, why: *Answer) !Request {
        const until = clock() + HEAD_SECONDS * 1000;
        var searched: usize = 0;
        const head = while (true) {
            // (an empty line that an old client sends after a form)
            while (std.mem.startsWith(u8, conn.buf[conn.from..conn.to], "\r\n")) conn.from += 2;
            const have = conn.buf[conn.from..conn.to];
            if (std.mem.indexOfPos(u8, have, searched -| 3, "\r\n\r\n")) |end| {
                conn.from += end + 4;
                break try a.dupe(u8, have[0 .. end + 2]);
            }
            searched = have.len;
            conn.moreUntil(until) catch |e| return switch (e) {
                error.Full => refuse(why, 431, "Request Header Fields Too Large"),
                else => e,
            };
        };
        const first = std.mem.indexOf(u8, head, "\r\n").?;
        var words = std.mem.splitScalar(u8, head[0..first], ' ');
        const method = words.first();
        const target = words.next() orelse return refuse(why, 400, "Bad Request");
        const version = words.next() orelse return refuse(why, 400, "Bad Request");
        if (words.next() != null or !token(method) or target.len == 0) return refuse(why, 400, "Bad Request");
        const newer = std.mem.eql(u8, version, "HTTP/1.1");
        if (!newer and !std.mem.eql(u8, version, "HTTP/1.0")) return refuse(why, 505, "HTTP Version Not Supported");
        for (target) |b| if (b <= ' ' or b == 127) return refuse(why, 400, "Bad Request");

        var headers: std.ArrayList(Header) = .empty;
        var length: ?usize = null;
        var chunked = false;
        var hosts: usize = 0;
        var keep = newer;
        var expects = false;
        var lines = std.mem.splitSequence(u8, head[first + 2 ..], "\r\n");
        while (lines.next()) |l| {
            if (l.len == 0) break;
            const colon = std.mem.indexOfScalar(u8, l, ':') orelse return refuse(why, 400, "Bad Request: a header without a colon");
            const h = Header{ .name = l[0..colon], .value = std.mem.trim(u8, l[colon + 1 ..], " \t") };
            if (!token(h.name)) return refuse(why, 400, "Bad Request: a header's name");
            for (h.value) |b| if (b < ' ' and b != '\t' or b == 127) return refuse(why, 400, "Bad Request: a header's value");
            try headers.append(a, h);
            if (eqlNoCase(h.name, "Host")) {
                hosts += 1;
            } else if (eqlNoCase(h.name, "Content-Length")) {
                if (length != null or h.value.len == 0) return refuse(why, 400, "Bad Request: Content-Length");
                for (h.value) |b| if (!std.ascii.isDigit(b)) return refuse(why, 400, "Bad Request: Content-Length");
                length = std.fmt.parseInt(usize, h.value, 10) catch return refuse(why, 413, "http: request body too large");
            } else if (eqlNoCase(h.name, "Transfer-Encoding")) {
                if (chunked or !newer or !eqlNoCase(h.value, "chunked")) return refuse(why, 501, "Not Implemented: Transfer-Encoding");
                chunked = true;
            } else if (eqlNoCase(h.name, "Connection")) {
                var all = std.mem.splitScalar(u8, h.value, ',');
                while (all.next()) |x| {
                    const w = std.mem.trim(u8, x, " \t");
                    if (eqlNoCase(w, "close")) keep = false;
                    if (eqlNoCase(w, "keep-alive") and !newer) keep = true;
                }
            } else if (eqlNoCase(h.name, "Expect")) {
                if (!eqlNoCase(h.value, "100-continue")) return refuse(why, 417, "Expectation Failed");
                expects = true;
            }
        }
        if (hosts > 1 or newer and hosts == 0) return refuse(why, 400, "Bad Request: want one Host header");
        if (chunked and length != null) return refuse(why, 400, "Bad Request: Content-Length and Transfer-Encoding");
        if ((length orelse 0) > BODY_BYTES) return refuse(why, 413, "http: request body too large");

        // (a proxy may give the whole URL)
        var rest = target;
        for ([_][]const u8{ "http://", "https://" }) |s| if (std.ascii.startsWithIgnoreCase(rest, s)) {
            const slash = std.mem.indexOfAnyPos(u8, rest, s.len, "/?") orelse rest.len;
            rest = rest[slash..];
            if (rest.len == 0 or rest[0] == '?') rest = try std.mem.concat(a, u8, &.{ "/", rest });
            break;
        };
        if (rest[0] != '/' and !std.mem.eql(u8, rest, "*")) return refuse(why, 400, "Bad Request");
        const mark = std.mem.indexOfScalar(u8, rest, '?') orelse rest.len;
        const path = unescape(a, rest[0..mark], false) catch return refuse(why, 400, "Bad Request: the URL's path");
        var r = Request{ .method = method, .path = path, .target = rest, .query = rest[@min(mark + 1, rest.len)..], .headers = headers.items, .keep = keep };
        if (length == null and !chunked) return r;
        if (expects and conn.from == conn.to) try conn.send("HTTP/1.1 100 Continue\r\n\r\n", clock() + WRITE_SECONDS * 1000);
        const end = clock() + BODY_SECONDS * 1000;
        r.body = if (length) |n| try conn.take(a, n, end) else try conn.chunks(a, end, why);
        return r;
    }

    // What a process of ours answers (Near): it always says how long that is.
    fn answer(conn: *Connection, a: Allocator, no_body: bool, until: i64, keep: *bool) !Answer {
        var searched: usize = 0;
        const head = while (true) {
            const have = conn.buf[conn.from..conn.to];
            if (std.mem.indexOfPos(u8, have, searched -| 3, "\r\n\r\n")) |end| {
                conn.from += end + 4;
                break try a.dupe(u8, have[0 .. end + 2]);
            }
            searched = have.len;
            try conn.moreUntil(until);
        };
        var lines = std.mem.splitSequence(u8, head, "\r\n");
        const first = lines.first();
        if (first.len < 12) return error.Invalid;
        var out = Answer{ .status = std.fmt.parseInt(u16, first[9..12], 10) catch return error.Invalid };
        var headers: std.ArrayList(Header) = .empty;
        var length: usize = 0;
        while (lines.next()) |l| {
            const colon = std.mem.indexOfScalar(u8, l, ':') orelse continue;
            const h = Header{ .name = l[0..colon], .value = std.mem.trim(u8, l[colon + 1 ..], " ") };
            if (eqlNoCase(h.name, "Content-Length")) {
                length = std.fmt.parseInt(usize, h.value, 10) catch return error.Invalid;
            } else if (eqlNoCase(h.name, "Connection")) {
                keep.* = false;
            } else if (!eqlNoCase(h.name, "Date")) try headers.append(a, h);
        }
        out.headers = headers.items;
        if (!no_body and out.status != 204 and out.status != 304) out.body = try conn.take(a, length, until);
        return out;
    }

    // The next n bytes.
    fn take(conn: *Connection, a: Allocator, n: usize, until: i64) ![]const u8 {
        var out: std.ArrayList(u8) = .empty;
        while (out.items.len < n) {
            if (conn.from == conn.to) try conn.moreUntil(until);
            const k = @min(n - out.items.len, conn.to - conn.from);
            try out.appendSlice(a, conn.buf[conn.from..][0..k]);
            conn.from += k;
        }
        return out.items;
    }

    fn line(conn: *Connection, until: i64, why: *Answer) ![]const u8 {
        while (true) {
            const have = conn.buf[conn.from..conn.to];
            if (std.mem.indexOf(u8, have, "\r\n")) |n| {
                conn.from += n + 2;
                return have[0..n]; // (until more is read)
            }
            if (have.len > 4096) return refuse(why, 400, "Bad Request: a chunk");
            try conn.moreUntil(until);
        }
    }

    fn chunks(conn: *Connection, a: Allocator, until: i64, why: *Answer) ![]const u8 {
        var out: std.ArrayList(u8) = .empty;
        while (true) {
            const l = try conn.line(until, why);
            const digits = std.mem.trimEnd(u8, l[0 .. std.mem.indexOfScalar(u8, l, ';') orelse l.len], " \t");
            if (digits.len == 0) return refuse(why, 400, "Bad Request: a chunk");
            for (digits) |d| if (!std.ascii.isHex(d)) return refuse(why, 400, "Bad Request: a chunk");
            const n = std.fmt.parseInt(usize, digits, 16) catch BODY_BYTES + 1;
            if (n > BODY_BYTES or out.items.len + n > BODY_BYTES) return refuse(why, 413, "http: request body too large");
            if (n == 0) break;
            try out.appendSlice(a, try conn.take(a, n, until));
            if ((try conn.line(until, why)).len != 0) return refuse(why, 400, "Bad Request: a chunk");
        }
        for (0..100) |_| if ((try conn.line(until, why)).len == 0) return out.items; // (trailers)
        return refuse(why, 400, "Bad Request: trailers");
    }

    fn write(conn: *Connection, a: Allocator, x: Answer, no_body: bool, keep: bool) !void {
        var out: std.Io.Writer.Allocating = .init(a);
        const w = &out.writer;
        try w.print("HTTP/1.1 {d} {s}\r\n", .{ x.status, (std.enums.fromInt(std.http.Status, x.status) orelse std.http.Status.ok).phrase() orelse "" });
        for (x.headers) |h| {
            if (!token(h.name)) continue;
            try w.print("{s}: ", .{h.name});
            for (h.value) |b| try w.writeByte(if (b == '\r' or b == '\n' or b == 0) ' ' else b);
            try w.writeAll("\r\n");
        }
        if (x.status != 204 and x.status != 304) try w.print("Content-Length: {d}\r\n", .{x.body.len});
        try w.writeAll("Date: ");
        try date(w);
        if (!keep) try w.writeAll("\r\nConnection: close");
        try w.writeAll("\r\n\r\n");
        const until = clock() + WRITE_SECONDS * 1000;
        const none = no_body or x.status == 204 or x.status == 304;
        if (!none and x.body.len <= 64 << 10) try w.writeAll(x.body);
        try conn.send(out.written(), until);
        if (!none and x.body.len > 64 << 10) try conn.send(x.body, until + @as(i64, @intCast(x.body.len / 100)));
    }

    fn send(conn: *Connection, data: []const u8, until: i64) !void {
        var rest = data;
        while (rest.len > 0) {
            try conn.ready(c.POLL.OUT, until);
            const n = c.send(conn.fd, rest.ptr, rest.len, c.MSG.DONTWAIT | c.MSG.NOSIGNAL);
            if (n < 0) switch (c.errno(n)) {
                .INTR, .AGAIN => continue,
                else => return error.InputOutput,
            };
            rest = rest[@intCast(n)..];
        }
    }

    // Before a connection is closed with a request half read, so that its
    // client can still read the answer.
    fn linger(conn: *Connection) void {
        _ = c.shutdown(conn.fd, c.SHUT.WR);
        const until = clock() + 500;
        while (true) {
            conn.from = 0;
            conn.to = 0;
            conn.moreUntil(until) catch return;
        }
    }
};

/// Another process of this server's, which listens at a socket (groups.zig).
pub const Near = struct {
    path: []const u8,
    mutex: std.Io.Mutex = .init,
    idle: std.ArrayList(*Connection) = .empty, // those without a request, which had one last

    const ANSWER_SECONDS = 600;

    /// Has it answer a request. error.Gone: it isn't there, or it ended before it had.
    pub fn ask(n: *Near, a: Allocator, r: *const Request) !Answer {
        const conn = n.free() orelse try n.begin();
        errdefer end(conn);
        var out: std.Io.Writer.Allocating = .init(a);
        const w = &out.writer;
        try w.print("{s} {s} HTTP/1.1\r\n", .{ r.method, r.target });
        var host = false;
        for (r.headers) |h| {
            // (those that are about the connection)
            const own = for ([_][]const u8{ "Connection", "Keep-Alive", "Transfer-Encoding", "Content-Length", "Expect", "Upgrade", "TE", "Trailer" }) |x| {
                if (eqlNoCase(h.name, x)) break true;
            } else false;
            if (!own) try w.print("{s}: {s}\r\n", .{ h.name, h.value });
            host = host or eqlNoCase(h.name, "Host");
        }
        if (!host) try w.writeAll("Host: group\r\n");
        if (r.body.len > 0 or !std.mem.eql(u8, r.method, "GET") and !std.mem.eql(u8, r.method, "HEAD")) try w.print("Content-Length: {d}\r\n", .{r.body.len});
        try w.writeAll("\r\n");
        try w.writeAll(r.body);
        conn.send(out.written(), clock() + WRITE_SECONDS * 1000) catch return error.Gone;
        var keep = true;
        const got = conn.answer(a, std.mem.eql(u8, r.method, "HEAD"), clock() + ANSWER_SECONDS * 1000, &keep) catch |e| return if (e == error.OutOfMemory) e else error.Gone;
        if (keep) n.give(conn) else end(conn);
        return got;
    }

    // One that is still there.
    fn free(n: *Near) ?*Connection {
        n.mutex.lockUncancelable(files.io);
        defer n.mutex.unlock(files.io);
        while (n.idle.pop()) |conn| {
            var p = [_]c.pollfd{.{ .fd = conn.fd, .events = c.POLL.IN, .revents = 0 }};
            // (the other side ends those that wait for long)
            if (clock() - conn.since < IDLE_SECONDS * 500 and c.poll(&p, 1, 0) == 0) return conn;
            end(conn);
        }
        return null;
    }

    fn give(n: *Near, conn: *Connection) void {
        conn.since = clock();
        n.mutex.lockUncancelable(files.io);
        defer n.mutex.unlock(files.io);
        if (n.idle.items.len < 64) if (n.idle.append(gpa, conn)) |_| return else |_| {};
        end(conn);
    }

    fn begin(n: *Near) !*Connection {
        const fd = reach(n.path) orelse return error.Gone;
        errdefer _ = c.close(fd);
        const buf = try gpa.alloc(u8, HEAD_BYTES);
        errdefer gpa.free(buf);
        const conn = try gpa.create(Connection);
        conn.* = .{ .fd = fd, .buf = buf };
        return conn;
    }

    fn end(conn: *Connection) void {
        _ = c.close(conn.fd);
        gpa.free(conn.buf);
        gpa.destroy(conn);
    }
};

/// A connection to the socket at path, or null.
pub fn reach(path: []const u8) ?c.fd_t {
    var at: c.sockaddr.un = .{ .path = @splat(0) };
    if (path.len >= at.path.len) return null;
    @memcpy(at.path[0..path.len], path);
    const fd = c.socket(c.AF.UNIX, c.SOCK.STREAM, 0);
    if (fd < 0) return null;
    _ = c.fcntl(fd, c.F.SETFD, @as(c_int, c.FD_CLOEXEC));
    if (c.connect(fd, @ptrCast(&at), @sizeOf(c.sockaddr.un)) == 0) return fd;
    _ = c.close(fd);
    return null;
}

fn token(s: []const u8) bool {
    for (s) |b| if (!std.ascii.isAlphanumeric(b) and std.mem.indexOfScalar(u8, "!#$%&'*+-.^_`|~", b) == null) return false;
    return s.len > 0;
}

/// Without its %XX, and as valid UTF-8. plus: a "+" is a space.
pub fn unescape(a: Allocator, s: []const u8, plus: bool) ![]const u8 {
    var out: std.ArrayList(u8) = .empty;
    var i: usize = 0;
    while (i < s.len) : (i += 1) {
        if (s[i] == '%') {
            if (i + 2 >= s.len) return error.Invalid;
            const high = std.fmt.charToDigit(s[i + 1], 16) catch return error.Invalid;
            const low = std.fmt.charToDigit(s[i + 2], 16) catch return error.Invalid;
            try out.append(a, high * 16 + low);
            i += 2;
        } else try out.append(a, if (plus and s[i] == '+') ' ' else s[i]);
    }
    return utf8(a, out.items);
}

/// s, with what isn't UTF-8 in it replaced.
pub fn utf8(a: Allocator, s: []const u8) ![]const u8 {
    if (std.unicode.utf8ValidateSlice(s)) return s;
    return std.fmt.allocPrint(a, "{f}", .{std.unicode.fmtUtf8(s)});
}

// The time now, as headers have it.
fn date(w: *std.Io.Writer) !void {
    const seconds: u64 = @intCast(@divFloor(files.now(), std.time.ns_per_s));
    const e = std.time.epoch.EpochSeconds{ .secs = seconds };
    const day = e.getEpochDay();
    const year = day.calculateYearDay();
    const month = year.calculateMonthDay();
    const t = e.getDaySeconds();
    try w.print("{s}, {d:0>2} {s} {d} {d:0>2}:{d:0>2}:{d:0>2} GMT", .{
        ([_][]const u8{ "Thu", "Fri", "Sat", "Sun", "Mon", "Tue", "Wed" })[day.day % 7],
        month.day_index + 1,
        ([_][]const u8{ "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec" })[@backingInt(month.month) - 1],
        year.year,
        t.getHoursIntoDay(),
        t.getMinutesIntoHour(),
        t.getSecondsIntoMinute(),
    });
}
