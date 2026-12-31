//! One of raisin's own programs in a process of its own: how a native program (native_main.zig) runs
//! one beside its own, as all its programs share a thread. The process is this executable again,
//! `PROGRAM --%program=NAME`, which answers what system.zig's Raisin is asked, over two pipes, and ends when they do.
//!
//! What goes over them is a letter, a length in 4 bytes, and that many bytes. To the process: a
//! request (c), the answer to a question of its program's (a), or, first, what is served (s). From there: a question (q), text that it prints (p),
//! whether something may leave (l), and how a request ended (d).
const std = @import("std");
const files = @import("files.zig");
const disk = @import("disk.zig");
const engines = @import("engine.zig");
const system = @import("system.zig");
const abouts = @import("about.zig");
const sites = @import("site.zig");

const c = std.c;
const Allocator = std.mem.Allocator;
const Raisin = system.Raisin;
const gpa = std.heap.c_allocator;

pub const PROGRAM = "--%program=";
const ASKED = ",asked";

/// How a request ended.
pub const Did = struct { status: i32, later: bool, response: ?[]const u8, body: []const u8, err: []const u8 };

pub const Far = struct {
    in: c.fd_t,
    out: c.fd_t,
    got: std.ArrayList(u8) = .empty, // what came last

    /// Starts it, and its top level.
    pub fn start(a: Allocator, name: []const u8, asked: ?*Raisin.Asked) !struct { *Far, Did } {
        const own = try engines.ownPath(a);
        const child = try std.process.spawn(files.io, .{
            .argv = &.{ own, try std.mem.concat(a, u8, &.{ PROGRAM, name, if (asked != null) ASKED else "" }) },
            .stdin = .pipe,
            .stdout = .pipe,
        });
        const f = try gpa.create(Far);
        f.* = .{ .in = child.stdout.?.handle, .out = child.stdin.?.handle };
        // (what is served may be another release's)
        if (asked) |x| try send(f.out, 's', &.{if (x.site) |site| try (abouts.About{ .file = "", .site = site.* }).bytes(a) else ""});
        return .{ f, try f.did(a, asked) };
    }

    /// The answer is in memory of a's.
    pub fn ask(f: *Far, a: Allocator, asked: ?*Raisin.Asked, request: []const u8) !Did {
        try send(f.out, 'c', &.{request});
        return f.did(a, asked);
    }

    fn did(f: *Far, a: Allocator, asked: ?*Raisin.Asked) !Did {
        while (true) switch (try receive(f.in, &f.got)) {
            'd' => {
                var r = Rest{ .text = try a.dupe(u8, f.got.items) };
                const status = try r.number();
                const flags = try r.number();
                return .{ .status = @bitCast(status), .later = flags & 2 != 0, .response = if (flags & 1 != 0) try r.next() else null, .body = try r.next(), .err = try r.next() };
            },
            'q' => {
                const x = asked orelse return error.InvalidData;
                var r = Rest{ .text = try a.dupe(u8, f.got.items) };
                const q = try r.next();
                const said = x.answer(x, a, q, r.text) catch |e| {
                    try send(f.out, 'a', &.{ "!", if (e == error.Failed) x.why else files.why(e) });
                    continue;
                };
                try send(f.out, 'a', if (said) |y| &.{ "+", y } else &.{"-"});
            },
            'l' => try send(f.out, 'a', &.{if (if (asked) |x| x.leaves(x) else true) "+" else "-"}),
            'p' => if (asked) |x| x.print(x, f.got.items),
            else => return error.InvalidData,
        };
    }
};

const Rest = struct {
    text: []const u8,

    fn number(r: *Rest) !u32 {
        if (r.text.len < 4) return error.InvalidData;
        defer r.text = r.text[4..];
        return std.mem.readInt(u32, r.text[0..4], .little);
    }

    fn next(r: *Rest) ![]const u8 {
        const n = try r.number();
        if (r.text.len < n) return error.InvalidData;
        defer r.text = r.text[n..];
        return r.text[0..n];
    }
};

fn bytes(n: usize) [4]u8 {
    var b: [4]u8 = undefined;
    std.mem.writeInt(u32, &b, @intCast(n), .little);
    return b;
}

fn send(fd: c.fd_t, what: u8, parts: []const []const u8) !void {
    var n: usize = 0;
    for (parts) |p| n += p.len;
    var small: [4096]u8 = undefined;
    small[0] = what;
    small[1..5].* = bytes(n);
    var at: usize = 5;
    // (what is short goes at once)
    for (parts) |p| {
        if (at + p.len <= small.len) {
            @memcpy(small[at..][0..p.len], p);
            at += p.len;
            continue;
        }
        if (!put(fd, small[0..at])) return error.Closed;
        at = 0;
        if (!put(fd, p)) return error.Closed;
    }
    if (at > 0 and !put(fd, small[0..at])) return error.Closed;
}

fn put(fd: c.fd_t, b: []const u8) bool {
    var at: usize = 0;
    while (at < b.len) {
        const n = c.write(fd, b[at..].ptr, b.len - at);
        if (n < 0 and c.errno(n) == .INTR) continue;
        if (n <= 0) return false;
        at += @intCast(n);
    }
    return true;
}

fn receive(fd: c.fd_t, to: *std.ArrayList(u8)) !u8 {
    var head: [5]u8 = undefined;
    try all(fd, &head);
    const n = std.mem.readInt(u32, head[1..5], .little);
    if (to.capacity > 4 << 20 and n < 1 << 20) to.clearAndFree(gpa);
    try to.resize(gpa, n);
    try all(fd, to.items);
    return head[0];
}

fn all(fd: c.fd_t, b: []u8) !void {
    var at: usize = 0;
    while (at < b.len) {
        const n = c.read(fd, b[at..].ptr, b.len - at);
        if (n < 0 and c.errno(n) == .INTR) continue;
        if (n <= 0) return error.Closed;
        at += @intCast(n);
    }
}

// ---- that process

const Asks = struct {
    asked: Raisin.Asked = .{ .answer = answer, .leaves = leaves, .print = print },
    got: std.ArrayList(u8) = .empty,

    fn of(x: *Raisin.Asked) *Asks {
        return @fieldParentPtr("asked", x);
    }

    fn told(s: *Asks) []const u8 {
        if ((receive(0, &s.got) catch c._exit(0)) != 'a' or s.got.items.len == 0) c._exit(3);
        return s.got.items;
    }

    fn answer(x: *Raisin.Asked, a: Allocator, q: []const u8, data: []const u8) anyerror!?[]const u8 {
        const s = of(x);
        send(1, 'q', &.{ &bytes(q.len), q, data }) catch c._exit(0);
        const said = s.told();
        if (said[0] == '-') return null;
        const text = try a.dupe(u8, said[1..]);
        if (said[0] == '+') return text;
        x.why = text;
        return error.Failed;
    }

    fn leaves(x: *Raisin.Asked) bool {
        send(1, 'l', &.{}) catch c._exit(0);
        return of(x).told()[0] == '+';
    }

    fn print(_: *Raisin.Asked, text: []const u8) void {
        send(1, 'p', &.{text}) catch c._exit(0);
    }
};

/// What it does. what: which program, and whether it asks more than about files.
pub fn serve(a: Allocator, what: []const u8) !i32 {
    // (who ends the server at a terminal ends this too, by the pipe)
    for ([_]std.posix.SIG{ .INT, .TERM, .HUP }) |s| std.posix.sigaction(s, &.{ .handler = .{ .handler = std.posix.SIG.IGN }, .mask = std.posix.sigemptyset(), .flags = 0 }, null);
    const asks = std.mem.endsWith(u8, what, ASKED);
    var s = Asks{};
    if (asks) {
        var given: std.ArrayList(u8) = .empty;
        if (try receive(0, &given) != 's') return error.InvalidData;
        if (try abouts.of(a, given.items)) |about| if (about.site) |site| {
            const own = try a.create(sites.Site);
            own.* = site;
            s.asked.site = own;
        };
    }
    var t = engines.Tools{ .a = a };
    var d = disk.Disk{};
    const r = Raisin.startWith(&t, if (asks) what[0 .. what.len - ASKED.len] else what, &d, if (asks) &s.asked else null) catch |e| {
        try done(.{ .status = 1, .later = false, .response = null, .body = "", .err = if (e == error.Failed) t.why else files.why(e) });
        return 1;
    };
    try done(.{ .status = 0, .later = false, .response = null, .body = "", .err = "" });
    var got: std.ArrayList(u8) = .empty;
    while (true) {
        if ((receive(0, &got) catch return 0) != 'c') return 3;
        try done(try r.asks(got.items));
    }
}

fn done(x: Did) !void {
    const response = x.response orelse "";
    const has = [_][]const u8{ &bytes(response.len), response };
    var parts: [8][]const u8 = undefined;
    const status = bytes(@as(u32, @bitCast(x.status)));
    const flags = bytes(@as(u32, @intFromBool(x.response != null)) | @as(u32, @intFromBool(x.later)) << 1);
    var n: usize = 0;
    for ([_][]const u8{ &status, &flags }) |p| {
        parts[n] = p;
        n += 1;
    }
    if (x.response != null) for (has) |p| {
        parts[n] = p;
        n += 1;
    };
    for ([_][]const u8{ &bytes(x.body.len), x.body, &bytes(x.err.len), x.err }) |p| {
        parts[n] = p;
        n += 1;
    }
    send(1, 'd', parts[0..n]) catch c._exit(0);
}
