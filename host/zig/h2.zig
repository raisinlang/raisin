//! gRPC's transport (grpc.zig): HTTP/2 without TLS, with nghttp2, a C library,
//! for a server and for calls to others. Each connection has a thread that
//! reads; what is sent goes out from the thread that has it, unless the other
//! side doesn't take it at once.
const std = @import("std");
const files = @import("files.zig");
const Bell = @import("web.zig").Bell;
const c = std.c;

const Allocator = std.mem.Allocator;
const gpa = std.heap.c_allocator;
const eql = std.mem.eql;
const EPOCH = @import("divide.zig").EPOCH;

/// The largest message (as gRPC has it).
const MESSAGE_BYTES = 4 << 20;
/// How many messages of a stream may wait for a client that doesn't read
/// them as fast as they come.
pub const BEHIND = 10000;
const CONNECTIONS = 4096;
const STREAMS = 10000; // of a connection
const WINDOW = 1 << 20;

pub const Code = enum(u8) {
    OK,
    CANCELED,
    UNKNOWN,
    INVALID_ARGUMENT,
    DEADLINE_EXCEEDED,
    NOT_FOUND,
    ALREADY_EXISTS,
    PERMISSION_DENIED,
    RESOURCE_EXHAUSTED,
    FAILED_PRECONDITION,
    ABORTED,
    OUT_OF_RANGE,
    UNIMPLEMENTED,
    INTERNAL,
    UNAVAILABLE,
    DATA_LOSS,
    UNAUTHENTICATED,

    pub fn of(name: []const u8) Code {
        return std.meta.stringToEnum(Code, name) orelse if (eql(u8, name, "CANCELLED")) .CANCELED else .UNKNOWN;
    }
};

pub const Status = struct { code: Code = .OK, message: []const u8 = "" };

/// What becomes of a stream. Told by the connection's thread, which holds nothing meanwhile.
pub const Event = union(enum) {
    /// A message came whole: of a server's stream, its request, the only one.
    message: []const u8,
    /// Of a call: it was taken, though no message came yet.
    taken,
    /// Nothing comes any more: of a call, how it ended; else the client left, or has all.
    /// retry: the other side didn't look at the call.
    closed: struct { status: Status, retry: bool = false },
};

pub const Handler = struct {
    event: *const fn (*Handler, *Stream, Event) void,
};

// ---- nghttp2's functions (nghttp2.h)

const Session = opaque {};
const Callbacks = opaque {};
const Option = opaque {};
const Head = extern struct { length: usize, stream: i32, type: u8, flags: u8, reserved: u8 };
const Header = extern struct { name: [*]const u8, value: [*]const u8, name_len: usize, value_len: usize, flags: u8 = 0 };
const Setting = extern struct { id: i32, value: u32 };
const Data = extern struct { source: ?*anyopaque = null, read: *const fn (*Session, i32, [*]u8, usize, *u32, ?*anyopaque, ?*anyopaque) callconv(.c) isize };
const DATA = 0;
const HEADERS = 1;
const GOAWAY = 7;
const LINGERS = 500; // ms
const END_STREAM = 1;
const DEFERRED = -508;
const FAILED = -902;
const EOF = 1;
const NO_END_STREAM = 2;
const REFUSED_STREAM = 7;
const CANCEL = 8;

extern "c" fn nghttp2_session_callbacks_new(**Callbacks) c_int;
extern "c" fn nghttp2_session_callbacks_set_on_begin_headers_callback(*Callbacks, *const fn (*Session, *const Head, ?*anyopaque) callconv(.c) c_int) void;
extern "c" fn nghttp2_session_callbacks_set_on_header_callback(*Callbacks, *const fn (*Session, *const Head, [*]const u8, usize, [*]const u8, usize, u8, ?*anyopaque) callconv(.c) c_int) void;
extern "c" fn nghttp2_session_callbacks_set_on_data_chunk_recv_callback(*Callbacks, *const fn (*Session, u8, i32, [*]const u8, usize, ?*anyopaque) callconv(.c) c_int) void;
extern "c" fn nghttp2_session_callbacks_set_on_frame_recv_callback(*Callbacks, *const fn (*Session, *const Head, ?*anyopaque) callconv(.c) c_int) void;
extern "c" fn nghttp2_session_callbacks_set_on_stream_close_callback(*Callbacks, *const fn (*Session, i32, u32, ?*anyopaque) callconv(.c) c_int) void;
extern "c" fn nghttp2_option_new(**Option) c_int;
extern "c" fn nghttp2_option_set_no_closed_streams(*Option, c_int) void;
extern "c" fn nghttp2_option_set_peer_max_concurrent_streams(*Option, u32) void;
extern "c" fn nghttp2_session_server_new2(**Session, *const Callbacks, ?*anyopaque, *const Option) c_int;
extern "c" fn nghttp2_session_client_new2(**Session, *const Callbacks, ?*anyopaque, *const Option) c_int;
extern "c" fn nghttp2_session_del(*Session) void;
extern "c" fn nghttp2_submit_settings(*Session, u8, [*]const Setting, usize) c_int;
extern "c" fn nghttp2_session_set_local_window_size(*Session, u8, i32, i32) c_int;
extern "c" fn nghttp2_session_mem_recv2(*Session, [*]const u8, usize) isize;
extern "c" fn nghttp2_session_mem_send2(*Session, *[*]const u8) isize;
extern "c" fn nghttp2_session_want_read(*Session) c_int;
extern "c" fn nghttp2_session_want_write(*Session) c_int;
extern "c" fn nghttp2_submit_response2(*Session, i32, [*]const Header, usize, ?*const Data) c_int;
extern "c" fn nghttp2_submit_request2(*Session, ?*const anyopaque, [*]const Header, usize, ?*const Data, ?*anyopaque) i32;
extern "c" fn nghttp2_submit_trailer(*Session, i32, [*]const Header, usize) c_int;
extern "c" fn nghttp2_submit_rst_stream(*Session, u8, i32, u32) c_int;
extern "c" fn nghttp2_submit_goaway(*Session, u8, i32, u32, ?[*]const u8, usize) c_int;
extern "c" fn nghttp2_session_get_last_proc_stream_id(*Session) i32;
extern "c" fn nghttp2_session_resume_data(*Session, i32) c_int;
extern "c" fn nghttp2_session_check_request_allowed(*Session) c_int;
extern "c" fn nghttp2_session_get_stream_user_data(*Session, i32) ?*anyopaque;
extern "c" fn nghttp2_session_set_stream_user_data(*Session, i32, ?*anyopaque) c_int;

fn header(name: []const u8, value: []const u8) Header {
    return .{ .name = name.ptr, .value = value.ptr, .name_len = name.len, .value_len = value.len };
}

var callbacks: *Callbacks = undefined;
var option: *Option = undefined;

/// Before anything else of this file.
pub fn init() !void {
    if (nghttp2_session_callbacks_new(&callbacks) != 0 or nghttp2_option_new(&option) != 0) return error.OutOfMemory;
    nghttp2_session_callbacks_set_on_begin_headers_callback(callbacks, Conn.began);
    nghttp2_session_callbacks_set_on_header_callback(callbacks, Conn.headerCame);
    nghttp2_session_callbacks_set_on_data_chunk_recv_callback(callbacks, Conn.dataCame);
    nghttp2_session_callbacks_set_on_frame_recv_callback(callbacks, Conn.frameCame);
    nghttp2_session_callbacks_set_on_stream_close_callback(callbacks, Conn.streamClosed);
    nghttp2_option_set_no_closed_streams(option, 1);
    nghttp2_option_set_peer_max_concurrent_streams(option, 100);
}

/// A request, or a call.
pub const Stream = struct {
    conn: *Conn,
    id: i32,
    refs: std.atomic.Value(u32) = .init(1), // (the first is the connection's)
    /// What it is to who handles it.
    owner: ?*anyopaque = null,
    path: std.ArrayList(u8) = .empty,
    timeout: ?u64 = null, // in ms: the client's
    epoch: ?u32 = null, // what the server in front knows of the group's divisions (divide.zig)

    // the rest with conn.mutex
    in: std.ArrayList(u8) = .empty, // not a whole message yet
    whole: bool = false, // a server's: the request came
    out: std.ArrayList([]u8) = .empty, // the messages to send, each with its length
    first: usize = 0, // of those: what isn't sent yet
    at: usize = 0, // in the first
    begun: bool = false, // are its headers sent?
    counted: bool = false, // is it among conn.partial?
    ended: ?Status = null, // nothing is sent after what out has
    closed: bool = false,
    // a call's
    http: u32 = 0,
    grpc: bool = false, // is the answer gRPC's?
    status: ?u32 = null,
    message: std.ArrayList(u8) = .empty,

    pub fn keep(s: *Stream) *Stream {
        _ = s.refs.fetchAdd(1, .monotonic);
        return s;
    }

    pub fn drop(s: *Stream) void {
        if (s.refs.fetchSub(1, .acq_rel) != 1) return;
        s.path.deinit(gpa);
        s.in.deinit(gpa);
        for (s.out.items[s.first..]) |m| gpa.free(m);
        s.out.deinit(gpa);
        if (s.ended) |e| gpa.free(e.message);
        s.message.deinit(gpa);
        s.conn.drop();
        gpa.destroy(s);
    }

    /// Of a server's stream: says that it was taken, though no message may come for a while.
    pub fn open(s: *Stream) void {
        s.conn.lock();
        defer s.conn.unlock();
        if (s.closed or s.begun) return;
        s.begin();
        s.conn.flush();
    }

    /// Sends a message. false: too many wait already.
    pub fn send(s: *Stream, data: []const u8) !bool {
        s.conn.lock();
        defer s.conn.unlock();
        if (s.closed or s.ended != null) return true;
        if (s.out.items.len - s.first >= BEHIND) return false;
        try s.add(data);
        if (!s.begun) s.begin() else _ = nghttp2_session_resume_data(s.conn.session, s.id);
        s.conn.flush();
        return true;
    }

    /// The end of a server's stream, after a message, if there is one.
    pub fn end(s: *Stream, data: ?[]const u8, status: Status) !void {
        s.conn.lock();
        defer s.conn.unlock();
        if (s.closed or s.ended != null) return;
        if (data) |d| try s.add(d);
        s.ended = .{ .code = status.code, .message = try gpa.dupe(u8, status.message) };
        if (s.begun) {
            _ = nghttp2_session_resume_data(s.conn.session, s.id);
        } else if (s.out.items.len > s.first) {
            s.begin();
        } else {
            var buf: [2][]const u8 = undefined;
            var arena: std.heap.ArenaAllocator = .init(gpa);
            defer arena.deinit();
            const n = try s.trailers(arena.allocator(), &buf);
            const hs = [_]Header{ header(":status", "200"), header("content-type", "application/grpc"), header("grpc-status", buf[0]), header("grpc-message", buf[1]) };
            s.begun = true;
            _ = nghttp2_submit_response2(s.conn.session, s.id, &hs, 2 + n, null);
        }
        s.conn.flush();
    }

    /// Ends a call that isn't waited for any more.
    pub fn cancel(s: *Stream) void {
        s.conn.lock();
        defer s.conn.unlock();
        if (s.closed) return;
        _ = nghttp2_submit_rst_stream(s.conn.session, 0, s.id, CANCEL);
        s.conn.flush();
    }

    fn add(s: *Stream, data: []const u8) !void {
        const m = try gpa.alloc(u8, 5 + data.len);
        errdefer gpa.free(m);
        m[0] = 0;
        std.mem.writeInt(u32, m[1..5], @intCast(data.len), .big);
        @memcpy(m[5..], data);
        if (s.first > 64 and s.first * 2 > s.out.items.len) {
            std.mem.copyForwards([]u8, s.out.items, s.out.items[s.first..]);
            s.out.shrinkRetainingCapacity(s.out.items.len - s.first);
            s.first = 0;
        }
        try s.out.append(gpa, m);
    }

    fn begin(s: *Stream) void {
        s.begun = true;
        const hs = [_]Header{ header(":status", "200"), header("content-type", "application/grpc") };
        _ = nghttp2_submit_response2(s.conn.session, s.id, &hs, hs.len, &.{ .read = read });
    }

    fn trailers(s: *Stream, a: Allocator, to: *[2][]const u8) !usize {
        const e = s.ended.?;
        to[0] = try std.fmt.allocPrint(a, "{d}", .{@backingInt(e.code)});
        var text: std.ArrayList(u8) = .empty;
        // (a few KB at most: it is a header)
        for (e.message[0..@min(e.message.len, 4000)]) |b| {
            if (b < ' ' or b > '~' or b == '%') try text.print(a, "%{X:0>2}", .{b}) else try text.append(a, b);
        }
        to[1] = text.items;
        return if (text.items.len > 0) 2 else 1;
    }

    // What is to be sent next (nghttp2 asks).
    fn read(session: *Session, id: i32, buf: [*]u8, size: usize, flags: *u32, _: ?*anyopaque, _: ?*anyopaque) callconv(.c) isize {
        const s: *Stream = @ptrCast(@alignCast(nghttp2_session_get_stream_user_data(session, id) orelse return FAILED));
        var n: usize = 0;
        while (n < size and s.first < s.out.items.len) {
            const m = s.out.items[s.first];
            const k = @min(size - n, m.len - s.at);
            @memcpy(buf[n..][0..k], m[s.at..][0..k]);
            n += k;
            s.at += k;
            if (s.at == m.len) {
                gpa.free(m);
                s.first += 1;
                s.at = 0;
            }
        }
        if (s.first < s.out.items.len or s.ended == null) return if (n == 0) DEFERRED else @intCast(n);
        flags.* |= EOF;
        if (!s.conn.serves) return @intCast(n);
        flags.* |= NO_END_STREAM;
        var arena: std.heap.ArenaAllocator = .init(gpa);
        defer arena.deinit();
        var both: [2][]const u8 = undefined;
        const k = s.trailers(arena.allocator(), &both) catch return FAILED;
        const hs = [_]Header{ header("grpc-status", both[0]), header("grpc-message", both[1]) };
        if (nghttp2_submit_trailer(session, id, &hs, k) != 0) return FAILED;
        return @intCast(n);
    }

    // How a call ended.
    fn result(s: *Stream, code: u32) Status {
        if (s.status) |n| return .{ .code = std.enums.fromInt(Code, n) orelse .UNKNOWN, .message = s.message.items };
        if (s.http != 0 and (s.http != 200 or !s.grpc)) return .{
            .code = switch (s.http) {
                400 => .INTERNAL,
                401 => .UNAUTHENTICATED,
                403 => .PERMISSION_DENIED,
                404 => .UNIMPLEMENTED,
                429, 502, 503, 504 => .UNAVAILABLE,
                else => .UNKNOWN,
            },
            .message = "the answer isn't gRPC's",
        };
        return switch (code) {
            0 => .{ .code = .INTERNAL, .message = "the answer ended without a status" },
            REFUSED_STREAM => .{ .code = .UNAVAILABLE, .message = "the server refused the stream" },
            CANCEL => .{ .code = .CANCELED, .message = "the server canceled the stream" },
            else => .{ .code = .INTERNAL, .message = "the stream was ended by an HTTP/2 error" },
        };
    }
};

pub const Conn = struct {
    fd: c.fd_t,
    serves: bool,
    handler: *Handler,
    session: *Session = undefined,
    refs: std.atomic.Value(u32) = .init(1),
    mutex: std.Io.Mutex = .init,
    out: std.ArrayList(u8) = .empty, // not taken by the other side yet
    broken: bool = false, // it can't be written to
    going: bool = false, // no more streams begin (GOAWAY was sent, or came)
    streams: std.AutoArrayHashMapUnmanaged(*Stream, void) = .empty, // that aren't closed
    events: std.ArrayList(struct { stream: *Stream, event: Event }) = .empty, // while it reads
    wakes: [2]c.fd_t = .{ -1, -1 },
    /// Of a server that is to hear of requests in the order in which they were begun, whichever came
    /// whole first (a group's: groups.zig).
    ordered: bool = false,
    partial: usize = 0, // (then) how many requests aren't whole yet

    fn create(fd: c.fd_t, serves: bool, handler: *Handler) !*Conn {
        const conn = try gpa.create(Conn);
        errdefer gpa.destroy(conn);
        conn.* = .{ .fd = fd, .serves = serves, .handler = handler };
        if (c.pipe(&conn.wakes) != 0) return error.InputOutput;
        errdefer for (conn.wakes) |w| {
            _ = c.close(w);
        };
        for (conn.wakes) |w| {
            _ = c.fcntl(w, c.F.SETFD, @as(c_int, c.FD_CLOEXEC));
            _ = c.fcntl(w, c.F.SETFL, @as(c_int, @bitCast(c.O{ .NONBLOCK = true })));
        }
        if ((if (serves) nghttp2_session_server_new2(&conn.session, callbacks, conn, option) else nghttp2_session_client_new2(&conn.session, callbacks, conn, option)) != 0) return error.OutOfMemory;
        const settings = [_]Setting{ .{ .id = 3, .value = STREAMS }, .{ .id = 4, .value = WINDOW } }; // (concurrent streams, and the window)
        _ = nghttp2_submit_settings(conn.session, 0, &settings, settings.len);
        _ = nghttp2_session_set_local_window_size(conn.session, 0, 0, 4 * WINDOW);
        const on: c_int = 1;
        _ = c.setsockopt(fd, c.IPPROTO.TCP, c.TCP.NODELAY, &on, @sizeOf(c_int));
        // (the system finds out if the other side is gone)
        _ = c.setsockopt(fd, c.SOL.SOCKET, c.SO.KEEPALIVE, &on, @sizeOf(c_int));
        if (@import("builtin").os.tag == .linux) for ([_]struct { u32, c_int }{ .{ 4, 15 }, .{ 5, 15 }, .{ 6, 4 } }) |x| {
            _ = c.setsockopt(fd, c.IPPROTO.TCP, x[0], &x[1], @sizeOf(c_int)); // (KEEPIDLE, KEEPINTVL, KEEPCNT)
        };
        return conn;
    }

    fn keep(conn: *Conn) *Conn {
        _ = conn.refs.fetchAdd(1, .monotonic);
        return conn;
    }

    pub fn drop(conn: *Conn) void {
        if (conn.refs.fetchSub(1, .acq_rel) != 1) return;
        nghttp2_session_del(conn.session);
        conn.hangUp();
        conn.out.deinit(gpa);
        conn.streams.deinit(gpa);
        conn.events.deinit(gpa);
        gpa.destroy(conn);
    }

    // (With mutex, or as the last who has it.)
    fn hangUp(conn: *Conn) void {
        for ([_]*c.fd_t{ &conn.fd, &conn.wakes[0], &conn.wakes[1] }) |fd| {
            if (fd.* >= 0) _ = c.close(fd.*);
            fd.* = -1;
        }
    }

    fn lock(conn: *Conn) void {
        conn.mutex.lockUncancelable(files.io);
    }

    fn unlock(conn: *Conn) void {
        conn.mutex.unlock(files.io);
    }

    // Sends what there is, as far as the other side takes it. (With mutex.)
    fn flush(conn: *Conn) void {
        while (!conn.broken) {
            while (conn.out.items.len < 1 << 16) {
                var data: [*]const u8 = undefined;
                const n = nghttp2_session_mem_send2(conn.session, &data);
                if (n < 0) conn.broken = true;
                if (n <= 0) break;
                conn.out.appendSlice(gpa, data[0..@intCast(n)]) catch {
                    conn.broken = true;
                };
            }
            if (conn.out.items.len == 0) return;
            const n = c.send(conn.fd, conn.out.items.ptr, conn.out.items.len, c.MSG.DONTWAIT | c.MSG.NOSIGNAL);
            if (n < 0) switch (c.errno(n)) {
                .INTR => continue,
                .AGAIN => return conn.wake(), // (its thread waits until it can be written)
                else => {
                    conn.broken = true;
                    break;
                },
            };
            const left = conn.out.items.len - @as(usize, @intCast(n));
            std.mem.copyForwards(u8, conn.out.items, conn.out.items[@intCast(n)..]);
            conn.out.shrinkRetainingCapacity(left);
        }
        conn.wake();
    }

    fn wake(conn: *Conn) void { // (with mutex)
        _ = c.write(conn.wakes[1], "w", 1);
    }

    // A new one, to a server: does that say anything? (Nothing is asked before: if it ends just then, no request is
    // lost that it may have taken.)
    fn greets(conn: *Conn) bool {
        conn.lock();
        conn.flush();
        conn.unlock();
        var p = [_]c.pollfd{.{ .fd = conn.fd, .events = c.POLL.IN, .revents = 0 }};
        const until = clock() + 5000;
        while (clock() < until) {
            if (c.poll(&p, 1, @intCast(@max(1, until - clock()))) <= 0) continue;
            var b: [1]u8 = undefined;
            const n = c.recv(conn.fd, &b, 1, c.MSG.PEEK | c.MSG.DONTWAIT);
            if (n > 0) return true;
            if (n == 0 or c.errno(n) != .INTR and c.errno(n) != .AGAIN) return false;
        }
        return true;
    }

    /// Its thread: until the connection ends. busy: is counted down by a server's.
    fn work(conn: *Conn) void {
        const began_at = clock();
        var greeted = !conn.serves;
        var lingers: i64 = 0; // until when
        const buf = gpa.alloc(u8, 1 << 16) catch return conn.finish();
        defer gpa.free(buf);
        while (true) {
            conn.lock();
            conn.flush();
            const waits = conn.out.items.len > 0;
            const broken = conn.broken;
            const over = broken or nghttp2_session_want_read(conn.session) == 0 and nghttp2_session_want_write(conn.session) == 0 and !waits or
                conn.going and conn.streams.count() == 0 and !waits;
            conn.unlock();
            // (one that takes no more leaves the end to the client: a request that crosses with GOAWAY would find the
            // connection cut, and couldn't tell that it wasn't taken)
            if (over and (broken or !conn.serves)) break;
            if (over and lingers == 0) lingers = clock() + LINGERS;
            if (lingers > 0 and clock() >= lingers) break;
            var p = [_]c.pollfd{
                .{ .fd = conn.fd, .events = c.POLL.IN | (if (waits) @as(i16, c.POLL.OUT) else 0), .revents = 0 },
                .{ .fd = conn.wakes[0], .events = c.POLL.IN, .revents = 0 },
            };
            // (one that never says that it is HTTP/2 holds nothing)
            const r = c.poll(&p, 2, if (lingers > 0) @intCast(@max(1, lingers - clock())) else if (greeted) -1 else 1000);
            if (r < 0 and c.errno(r) != .INTR) break;
            if (!greeted and clock() - began_at > 10_000) break;
            if (p[1].revents != 0) {
                var b: [64]u8 = undefined;
                while (c.read(conn.wakes[0], &b, b.len) == b.len) {}
            }
            if (p[0].revents & ~@as(i16, c.POLL.OUT) == 0) continue;
            const n = c.recv(conn.fd, buf.ptr, buf.len, c.MSG.DONTWAIT);
            if (n < 0) switch (c.errno(n)) {
                .INTR, .AGAIN => continue,
                else => break,
            };
            if (n == 0) break;
            greeted = true;
            conn.lock();
            const used = nghttp2_session_mem_recv2(conn.session, buf.ptr, @intCast(n));
            if (used < 0) conn.broken = true;
            // (what is to be said of what came goes with the answers to it, if those come soon: work's flush)
            conn.tell();
        }
        conn.finish();
    }

    // Tells the handler what came. (With mutex, which is given back.)
    fn tell(conn: *Conn) void {
        var events = conn.events;
        conn.events = .empty;
        if (conn.partial > 0) conn.wait(&events);
        conn.unlock();
        defer events.deinit(gpa);
        for (events.items) |e| {
            conn.handler.event(conn.handler, e.stream, e.event);
            if (e.event == .message) gpa.free(e.event.message);
            e.stream.drop();
        }
    }

    // Those of requests that began after one that isn't whole wait for that. (With mutex.)
    fn wait(conn: *Conn, events: *@FieldType(Conn, "events")) void {
        var first: i32 = std.math.maxInt(i32);
        for (conn.streams.keys()) |s| {
            if (s.counted) first = @min(first, s.id);
        }
        var n: usize = 0;
        for (events.items) |e| {
            if (e.stream.id < first) {
                events.items[n] = e;
                n += 1;
            } else conn.events.append(gpa, e) catch @panic("no memory");
        }
        events.shrinkRetainingCapacity(n);
    }

    // Request s waits for nothing any more. (With mutex.)
    fn counts(conn: *Conn, s: *Stream) void {
        if (!s.counted) return;
        s.counted = false;
        conn.partial -= 1;
    }

    // The connection has ended, and so have its streams.
    fn finish(conn: *Conn) void {
        conn.lock();
        conn.broken = true;
        conn.going = true;
        while (conn.streams.count() > 0) {
            const s = conn.streams.keys()[0];
            conn.closeStream(s, .{ .status = if (s.status != null) s.result(0) else .{ .code = .UNAVAILABLE, .message = "error reading from server: EOF" } });
        }
        conn.hangUp(); // (requests that the program didn't see yet may hold conn for long)
        conn.tell();
        conn.drop();
    }

    fn closeStream(conn: *Conn, s: *Stream, how: @FieldType(Event, "closed")) void {
        s.closed = true;
        conn.counts(s);
        _ = conn.streams.swapRemove(s);
        // (the connection's hold on it goes to the event)
        conn.events.append(gpa, .{ .stream = s, .event = .{ .closed = how } }) catch s.drop();
    }

    // ---- what nghttp2 says of what came (with mutex)

    fn of(x: ?*anyopaque) *Conn {
        return @ptrCast(@alignCast(x.?));
    }

    fn at(session: *Session, id: i32) ?*Stream {
        return @ptrCast(@alignCast(nghttp2_session_get_stream_user_data(session, id)));
    }

    fn began(session: *Session, h: *const Head, x: ?*anyopaque) callconv(.c) c_int {
        const conn = of(x);
        if (!conn.serves or at(session, h.stream) != null) return 0;
        const s = gpa.create(Stream) catch return FAILED;
        s.* = .{ .conn = conn.keep(), .id = h.stream };
        conn.streams.put(gpa, s, {}) catch return FAILED;
        s.counted = conn.ordered;
        conn.partial += @intFromBool(conn.ordered);
        _ = nghttp2_session_set_stream_user_data(session, h.stream, s);
        return 0;
    }

    fn headerCame(session: *Session, h: *const Head, name_: [*]const u8, name_len: usize, value_: [*]const u8, value_len: usize, _: u8, x: ?*anyopaque) callconv(.c) c_int {
        const s = at(session, h.stream) orelse return 0;
        const name = name_[0..name_len];
        const value = value_[0..value_len];
        if (of(x).serves) {
            if (eql(u8, name, ":path")) s.path.appendSlice(gpa, value) catch return FAILED;
            if (eql(u8, name, "content-type")) s.grpc = std.mem.startsWith(u8, value, "application/grpc");
            if (eql(u8, name, "grpc-timeout")) s.timeout = duration(value);
            if (eql(u8, name, EPOCH)) s.epoch = std.fmt.parseInt(u32, value, 10) catch null;
        } else {
            if (eql(u8, name, ":status")) s.http = std.fmt.parseInt(u32, value, 10) catch 0;
            if (eql(u8, name, "content-type")) s.grpc = std.mem.startsWith(u8, value, "application/grpc");
            if (eql(u8, name, "grpc-status")) s.status = std.fmt.parseInt(u32, value, 10) catch 2;
            if (eql(u8, name, "grpc-message")) {
                s.message.clearRetainingCapacity();
                var i: usize = 0;
                while (i < value.len) : (i += 1) {
                    const hex = if (value[i] == '%' and i + 2 < value.len + 0) std.fmt.parseInt(u8, value[i + 1 ..][0..2], 16) catch null else null;
                    s.message.append(gpa, hex orelse value[i]) catch return FAILED;
                    if (hex != null) i += 2;
                }
            }
        }
        return 0;
    }

    fn dataCame(session: *Session, _: u8, id: i32, data: [*]const u8, len: usize, x: ?*anyopaque) callconv(.c) c_int {
        const conn = of(x);
        const s = at(session, id) orelse return 0;
        if (s.whole) return 0; // (one request is all that is read)
        s.in.appendSlice(gpa, data[0..len]) catch return FAILED;
        var from: usize = 0;
        while (s.in.items.len - from >= 5 and !s.whole) {
            const m = s.in.items[from..];
            const n = std.mem.readInt(u32, m[1..5], .big);
            if (m[0] != 0 or n > MESSAGE_BYTES) {
                const why: Status = if (m[0] != 0) .{ .code = .UNIMPLEMENTED, .message = "the message is compressed, which isn't supported" } else .{ .code = .RESOURCE_EXHAUSTED, .message = "the message is larger than 4 MB" };
                s.whole = true;
                conn.counts(s);
                if (conn.serves) {
                    s.ended = .{ .code = why.code, .message = gpa.dupe(u8, why.message) catch return FAILED };
                    s.begin();
                } else {
                    s.status = @backingInt(why.code);
                    s.message.clearRetainingCapacity();
                    s.message.appendSlice(gpa, why.message) catch return FAILED;
                    _ = nghttp2_submit_rst_stream(session, 0, id, CANCEL);
                }
                return 0;
            }
            if (m.len < 5 + n) break;
            const copy = gpa.dupe(u8, m[5..][0..n]) catch return FAILED;
            conn.events.append(gpa, .{ .stream = s.keep(), .event = .{ .message = copy } }) catch return FAILED;
            from += 5 + n;
            s.whole = conn.serves;
            if (s.whole) conn.counts(s);
        }
        std.mem.copyForwards(u8, s.in.items, s.in.items[from..]);
        s.in.shrinkRetainingCapacity(s.in.items.len - from);
        return 0;
    }

    fn frameCame(session: *Session, h: *const Head, x: ?*anyopaque) callconv(.c) c_int {
        const conn = of(x);
        if (h.type == GOAWAY and !conn.serves) conn.going = true;
        const s = at(session, h.stream) orelse return 0;
        if (s.closed) return 0;
        if (!conn.serves) {
            if (h.type == HEADERS and h.flags & END_STREAM == 0 and s.http == 200 and s.grpc and s.status == null)
                conn.events.append(gpa, .{ .stream = s.keep(), .event = .taken }) catch return FAILED;
            return 0;
        }
        if (h.type == HEADERS and !s.grpc and !s.begun) {
            s.begun = true;
            s.whole = true;
            conn.counts(s);
            const hs = [_]Header{header(":status", "415")};
            _ = nghttp2_submit_response2(session, h.stream, &hs, 1, null);
        } else if ((h.type == HEADERS or h.type == DATA) and h.flags & END_STREAM != 0 and !s.whole) {
            s.whole = true;
            conn.counts(s);
            s.ended = .{ .code = .INTERNAL, .message = gpa.dupe(u8, "the request has no message") catch return FAILED };
            s.begin();
        }
        return 0;
    }

    fn streamClosed(session: *Session, id: i32, code: u32, x: ?*anyopaque) callconv(.c) c_int {
        const conn = of(x);
        const s = at(session, id) orelse return 0;
        _ = nghttp2_session_set_stream_user_data(session, id, null);
        if (!s.closed) conn.closeStream(s, .{ .status = s.result(code), .retry = !conn.serves and code == REFUSED_STREAM and s.http == 0 });
        return 0;
    }
};

// grpc-timeout, in ms.
fn duration(x: []const u8) ?u64 {
    if (x.len < 2 or x.len > 9) return null;
    const n = std.fmt.parseInt(u64, x[0 .. x.len - 1], 10) catch return null;
    return switch (x[x.len - 1]) {
        'H' => n * 3_600_000,
        'M' => n * 60_000,
        'S' => n * 1000,
        'm' => n,
        'u' => n / 1000,
        'n' => n / 1_000_000,
        else => null,
    };
}

pub fn clock() i64 {
    return @intCast(@divFloor(std.Io.Clock.awake.now(files.io).nanoseconds, std.time.ns_per_ms));
}

fn pause(ms: u32) void {
    std.Io.sleep(files.io, .fromMilliseconds(ms), .awake) catch {};
}

// ---- a server

pub const Server = struct {
    fd: c.fd_t, // listens
    handler: *Handler,
    mutex: std.Io.Mutex = .init,
    conns: std.AutoArrayHashMapUnmanaged(*Conn, void) = .empty,
    closing: std.atomic.Value(bool) = .init(false),
    bell: Bell = .{},
    ordered: bool = false, // (Conn's)

    /// Takes connections, until close.
    pub fn work(s: *Server) void {
        while (!s.closing.load(.acquire)) {
            if (s.open() >= CONNECTIONS) {
                pause(5);
                continue;
            }
            if (!s.bell.accepts(s.fd)) continue;
            const fd = c.accept(s.fd, null, null);
            if (fd < 0) {
                if (c.errno(fd) != .INTR and c.errno(fd) != .CONNABORTED) pause(20);
                continue;
            }
            _ = c.fcntl(fd, c.F.SETFD, @as(c_int, c.FD_CLOEXEC));
            s.take(fd);
        }
    }

    /// Serves that connection.
    pub fn take(s: *Server, fd: c.fd_t) void {
        const conn = Conn.create(fd, true, s.handler) catch {
            _ = c.close(fd);
            return;
        };
        conn.ordered = s.ordered;
        s.mutex.lockUncancelable(files.io);
        const late = s.closing.load(.acquire);
        if (!late) s.conns.put(gpa, conn, {}) catch {};
        s.mutex.unlock(files.io);
        if (late) { // (the other side tries again, elsewhere)
            conn.hangUp();
            return conn.drop();
        }
        const t = std.Thread.spawn(.{ .stack_size = 1 << 20 }, one, .{ s, conn }) catch {
            s.forget(conn);
            conn.drop();
            return;
        };
        t.detach();
    }

    fn one(s: *Server, conn: *Conn) void {
        _ = conn.keep();
        conn.work();
        s.forget(conn);
        conn.drop();
    }

    fn forget(s: *Server, conn: *Conn) void {
        s.mutex.lockUncancelable(files.io);
        defer s.mutex.unlock(files.io);
        _ = s.conns.swapRemove(conn);
    }

    /// How many connections there are.
    pub fn open(s: *Server) usize {
        s.mutex.lockUncancelable(files.io);
        defer s.mutex.unlock(files.io);
        return s.conns.count();
    }

    /// No request is taken any more; the connections end with those that they have.
    pub fn close(s: *Server) void {
        s.mutex.lockUncancelable(files.io);
        s.closing.store(true, .release);
        s.mutex.unlock(files.io);
        _ = c.shutdown(s.fd, c.SHUT.RDWR);
        s.goAway();
    }

    /// The connections end with the requests that they have: a client makes another.
    pub fn goAway(s: *Server) void {
        s.mutex.lockUncancelable(files.io);
        defer s.mutex.unlock(files.io);
        for (s.conns.keys()) |conn| {
            conn.lock();
            defer conn.unlock();
            _ = nghttp2_submit_goaway(conn.session, 0, nghttp2_session_get_last_proc_stream_id(conn.session), 0, null, 0);
            conn.going = true;
            conn.flush();
            conn.wake();
        }
    }
};

// ---- calls

/// Another server. It is connected to when there is a call.
pub const Target = struct {
    address: []const u8, // HOST:PORT
    handler: *Handler,
    /// How it is connected to, if not over TCP: the connection, or null.
    dials: ?*const fn (*Target) ?c.fd_t = null,
    mutex: std.Io.Mutex = .init,
    conn: ?*Conn = null, // with a hold
    connecting: bool = false,
    waiting: std.ArrayList(Call) = .empty, // for that

    pub const Call = struct {
        path: []const u8, // (both stay until it is over)
        data: []const u8,
        timeout: ?u64, // in ms
        epoch: ?u32 = null,
        owner: *anyopaque,
        /// The call has its stream (with a hold), or couldn't be made.
        made: *const fn (*anyopaque, error{Unavailable}!*Stream, why: []const u8) void,
    };

    pub fn call(t: *Target, x: Call) !void {
        t.mutex.lockUncancelable(files.io);
        defer t.mutex.unlock(files.io);
        if (t.conn) |conn| {
            if (try begin(conn, x)) return;
            t.conn = null;
            conn.drop();
        }
        try t.waiting.append(gpa, x);
        if (t.connecting) return;
        const thread = try std.Thread.spawn(.{ .stack_size = 1 << 20 }, connect, .{t});
        thread.detach();
        t.connecting = true;
    }

    // false: the connection takes no more.
    fn begin(conn: *Conn, x: Call) !bool {
        conn.lock();
        defer conn.unlock();
        if (conn.going or conn.broken or nghttp2_session_check_request_allowed(conn.session) == 0) return false;
        const s = try gpa.create(Stream);
        s.* = .{ .conn = conn.keep(), .id = 0, .owner = x.owner, .ended = .{ .message = "" }, .begun = true };
        try s.add(x.data);
        var buf: [16]u8 = undefined;
        const time = std.fmt.bufPrint(&buf, "{d}m", .{@min(x.timeout orelse 0, 99_999_999)}) catch unreachable;
        var number: [16]u8 = undefined;
        const epoch = std.fmt.bufPrint(&number, "{d}", .{x.epoch orelse 0}) catch unreachable;
        var hs = [_]Header{
            header(":method", "POST"),                     header(":scheme", "http"),
            header(":path", x.path),                       header(":authority", "raisin"),
            header("content-type", "application/grpc"), header("te", "trailers"),
            header("user-agent", "raisin"),               undefined,
            undefined,
        };
        var count = hs.len - 2;
        if (x.timeout != null) {
            hs[count] = header("grpc-timeout", time);
            count += 1;
        }
        if (x.epoch != null) {
            hs[count] = header(EPOCH, epoch);
            count += 1;
        }
        s.id = nghttp2_submit_request2(conn.session, null, &hs, count, &.{ .read = Stream.read }, s);
        if (s.id < 0) {
            s.drop();
            return false;
        }
        try conn.streams.put(gpa, s, {});
        // (before anything comes of it: its thread waits for the lock)
        x.made(x.owner, s.keep(), "");
        conn.flush();
        return true;
    }

    fn connect(t: *Target) void {
        var buf: [512]u8 = undefined;
        var why: []const u8 = "";
        var conn: ?*Conn = if (if (t.dials) |d| d(t) else dial(t.address, &buf, &why)) |fd| Conn.create(fd, false, t.handler) catch null else null;
        if (conn) |x| if (!x.greets()) {
            x.hangUp();
            x.drop();
            conn = null;
        };
        t.mutex.lockUncancelable(files.io);
        t.connecting = false;
        var waiting = t.waiting;
        t.waiting = .empty;
        if (conn) |x| t.conn = x.keep();
        for (waiting.items) |x| {
            const made = if (conn) |to| begin(to, x) catch false else false;
            if (!made) x.made(x.owner, error.Unavailable, if (why.len > 0) why else "connection error: the connection was closed");
        }
        t.mutex.unlock(files.io);
        waiting.deinit(gpa);
        const x = conn orelse return;
        _ = x.keep();
        x.work();
        t.mutex.lockUncancelable(files.io);
        if (t.conn == x) {
            t.conn = null;
            x.drop();
        }
        t.mutex.unlock(files.io);
        x.drop();
    }
};

extern "c" fn getnameinfo(*const c.sockaddr, c.socklen_t, [*]u8, c.socklen_t, ?[*]u8, c.socklen_t, c_int) c_int;
const NUMERIC: c_int = if (@import("builtin").os.tag == .linux) 1 else 2; // (NI_NUMERICHOST)

fn dial(address: []const u8, buf: []u8, why: *[]const u8) ?c.fd_t {
    var arena: std.heap.ArenaAllocator = .init(gpa);
    defer arena.deinit();
    const a = arena.allocator();
    const colon = std.mem.lastIndexOfScalar(u8, address, ':') orelse address.len;
    const host = a.dupeSentinel(u8, std.mem.trim(u8, address[0..colon], "[]"), 0) catch return null;
    const port = a.dupeSentinel(u8, address[@min(colon + 1, address.len)..], 0) catch return null;
    var hints = std.mem.zeroes(c.addrinfo);
    hints.socktype = c.SOCK.STREAM;
    var found: ?*c.addrinfo = null;
    const START = "connection error: desc = \"transport: Error while dialing: dial tcp";
    if (@backingInt(c.getaddrinfo(host, port, &hints, &found)) != 0) {
        why.* = std.fmt.bufPrint(buf, START ++ ": lookup {s}: no such host\"", .{host}) catch START;
        return null;
    }
    defer c.freeaddrinfo(found.?);
    var it = found;
    while (it) |x| : (it = x.next) {
        const fd = c.socket(@intCast(x.family), c.SOCK.STREAM, 0);
        if (fd < 0) continue;
        _ = c.fcntl(fd, c.F.SETFD, @as(c_int, c.FD_CLOEXEC));
        _ = c.fcntl(fd, c.F.SETFL, @as(c_int, @bitCast(c.O{ .NONBLOCK = true })));
        const r = c.connect(fd, x.addr.?, x.addrlen);
        var e = if (r == 0) .SUCCESS else c.errno(r);
        if (e == .INPROGRESS) {
            var p = [_]c.pollfd{.{ .fd = fd, .events = c.POLL.OUT, .revents = 0 }};
            const n = c.poll(&p, 1, 20_000);
            var got: c_int = 0;
            var len: c.socklen_t = @sizeOf(c_int);
            _ = c.getsockopt(fd, c.SOL.SOCKET, c.SO.ERROR, &got, &len);
            e = if (n == 0) .TIMEDOUT else @fromBackingInt(@intCast(got));
        }
        if (e == .SUCCESS) return fd;
        _ = c.close(fd);
        var shown: [64:0]u8 = @splat(0);
        _ = getnameinfo(x.addr.?, x.addrlen, &shown, shown.len, null, 0, NUMERIC);
        const at = std.mem.sliceTo(&shown, 0);
        const v6 = std.mem.indexOfScalar(u8, at, ':') != null;
        why.* = std.fmt.bufPrint(buf, START ++ " {s}{s}{s}:{s}: connect: {s}\"", .{ if (v6) "[" else "", at, if (v6) "]" else "", port, switch (e) {
            .CONNREFUSED => "connection refused",
            .TIMEDOUT => "connection timed out",
            .HOSTUNREACH => "no route to host",
            .NETUNREACH => "network is unreachable",
            else => @tagName(e),
        } }) catch START;
    }
    return null;
}
