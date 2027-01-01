//! "raisin stay SOCKET": a process that stays, with the compiler and the type checker loaded and warm, and runs commands for
//! others, each in a copy of itself (fork). A copy starts in about a millisecond and has all that is loaded, and what one
//! command does, or how it ends, is nothing to the next.
//!
//! Whoever has RAISIN_STAY=SOCKET in its environment has it do what is given to bin/raisin, if it can be reached: the copy
//! has the asker's directory, environment and standard input and output, and ends when the asker does. The tests run so
//! (tests/stay.mjs), without knowing.
//!
//! An asker sends its three files, then a length and that many bytes: texts, each with a 0 after it (its own program, its directory, how
//! many arguments, those, the environment). The answer is one byte, the exit status; none at all if the copy was killed.
const std = @import("std");
const files = @import("files.zig");
const v8 = @import("v8.zig");
const engine = @import("engine_v8.zig");
const command = @import("command.zig");
const serve = @import("serve.zig");
const Tools = @import("tools.zig").Tools;

const c = std.c;
const Allocator = std.mem.Allocator;
const eql = std.mem.eql;
const starts = std.mem.startsWith;

/// (Elsewhere, V8's code doesn't live through a fork, or that isn't tried.)
pub const able = @import("builtin").os.tag == .linux;
pub const STAY = "stay";
pub const SERVES = "--serves";
const FD = "RAISIN_STAY_FD"; // for itself, when it starts anew

/// What V8 needs to be copied: no threads but the one that runs programs. (And with more room for new objects from the
/// start, most commands end before it is full.)
pub const FLAGS = "--single-threaded --min-semi-space-size=16";

// ---- who asks

// Not what stays itself, asks the user, or has a journal (whose keeper has threads, and may be killed and started again at once).
// What makes a server's next program is for one that stays for that (Warm.serves).
fn suits(args: []const [:0]const u8) bool {
    if (args.len == 0) return false;
    if (makes(args)) return true;
    for ([_][]const u8{ "repl", "serve", STAY, "watch" }) |x| if (eql(u8, args[0], x)) return false;
    if (starts(u8, args[0], "--%")) return false; // (one of its own: question.zig, called.zig)
    if (args.len > 1 and eql(u8, args[1], "--quick")) return false;
    for (args) |x| {
        if (eql(u8, x, "--")) break;
        for ([_][]const u8{ "--journal=", "--backup=", "--live" }) |y| if (starts(u8, x, y)) return false;
    }
    return true;
}

fn makes(args: []const [:0]const u8) bool {
    return args.len > 1 and eql(u8, args[0], "serve") and starts(u8, args[1], serve.MAKE);
}

/// Has the one that stays do it: the exit status. null: do it here.
pub fn ask(a: Allocator, args: []const [:0]const u8) ?i32 {
    if (!able or !suits(args)) return null;
    const path = files.env("RAISIN_STAY") orelse return null;
    if (files.env("RAISIN_ROOT") != null or files.env("RAISIN_V8") != null) return null;
    const fd = @import("web.zig").reach(path) orelse return null;
    defer _ = c.close(fd);
    const text = request(a, args) catch return null;
    var n = text.len;
    var v = [1]std.posix.iovec_const{.{ .base = @ptrCast(&n), .len = @sizeOf(usize) }};
    // (the fourth is what a server hears from what makes its next program: live.zig)
    const n_fds: usize = if (makes(args)) 4 else 3;
    var control: Control = .{ .len = Control.size(n_fds), .fds = .{ 0, 1, 2, 3 } };
    const m = c.msghdr_const{ .name = null, .namelen = 0, .iov = &v, .iovlen = 1, .control = &control, .controllen = @sizeOf(Control), .flags = 0 };
    if (c.sendmsg(fd, &m, c.MSG.NOSIGNAL) != @sizeOf(usize)) return null;
    var rest = text;
    while (rest.len > 0) {
        const sent = c.send(fd, rest.ptr, rest.len, c.MSG.NOSIGNAL);
        if (sent <= 0) return null;
        rest = rest[@intCast(sent)..];
    }
    var answer: [2]u8 = undefined;
    if (!whole(fd, answer[0..1])) return null; // (it didn't take it)
    if (answer[0] != TAKEN) return null;
    if (whole(fd, answer[1..])) return answer[1];
    files.put(2, "raisin: killed\n");
    return 137;
}

const TAKEN = 1;
const Control = extern struct {
    len: usize = size(4),
    level: c_int = c.SOL.SOCKET,
    type: c_int = 1, // (SCM_RIGHTS)
    fds: [4]c.fd_t,

    fn size(n: usize) usize {
        return 16 + n * @sizeOf(c.fd_t);
    }
};

fn request(a: Allocator, args: []const [:0]const u8) ![]const u8 {
    var out: std.ArrayList(u8) = .empty;
    try out.appendSlice(a, try std.process.executablePathAlloc(files.io, a));
    try out.append(a, 0);
    try out.appendSlice(a, try std.process.currentPathAlloc(files.io, a));
    try out.append(a, 0);
    try out.print(a, "{d}\x00", .{args.len});
    for (args) |x| try out.appendSlice(a, x[0 .. x.len + 1]);
    var i: usize = 0;
    while (c.environ[i]) |x| : (i += 1) try out.appendSlice(a, std.mem.span(x)[0 .. std.mem.len(x) + 1]);
    return out.items;
}

fn whole(fd: c.fd_t, to: []u8) bool {
    var n: usize = 0;
    while (n < to.len) {
        const got = c.read(fd, to[n..].ptr, to.len - n);
        if (got < 0 and std.posix.errno(got) == .INTR) continue;
        if (got <= 0) return false;
        n += @intCast(got);
    }
    return true;
}

// ---- what stays

/// The compiler and the checker, loaded and warm.
pub const Warm = struct {
    tools: *Tools,
    serves: bool, // also what makes a server's next program?
    of: []const files.Stamp, // what they were made of

    pub fn init(t: *Tools, serves: bool) !Warm {
        const a = t.a;
        const of = try t.madeOf(serves);
        // V8 first compiles each function quickly, and well once it has run for long. What it did here, a copy needn't:
        // with fewer rounds, each copy would have to do the slow part again.
        const file = try std.fmt.allocPrint(a, "{s}/system/warm.ray", .{t.root});
        for (0..ROUNDS) |_| {
            const said = try t.checkFile(file, &.{"--print"});
            if (said.status != .fine) return t.failed("{s}", .{said.text});
            _ = try t.runHere(try t.makeWith(null, file, &.{}, "main"));
        }
        if (serves) try warmUpgrades(t);
        t.engine.tidies();
        return .{ .tools = t, .serves = serves, .of = of };
    }

    // system/served, a small server's program, is upgraded from one version to the next, without a server: what would pause and stop that
    // is told that it did.
    fn warmUpgrades(t: *Tools) !void {
        const a = t.a;
        t.kept = try a.create(std.meta.Child(std.meta.Child(@TypeOf(t.kept))));
        t.kept.?.* = .empty;
        command.warm = t;
        command.asks = struct {
            fn done(_: []const u8) anyerror!void {}
        }.done;
        defer command.asks = command.askServer;
        const dir = try std.fmt.allocPrint(a, "{s}/raisin-warm-{d}-{x}", .{ files.env("TMPDIR") orelse "/tmp", c.getpid(), @as(u32, @truncate(@as(u64, @intCast(files.now())))) });
        try std.Io.Dir.cwd().createDirPath(files.io, dir);
        defer std.Io.Dir.cwd().deleteTree(files.io, dir) catch {};
        const at = struct {
            fn at(x: Allocator, comptime f: []const u8, d: []const u8) ![:0]const u8 {
                return std.fmt.allocPrintSentinel(x, f, .{d}, 0);
            }
        }.at;
        const from = try std.fmt.allocPrint(a, "{s}/system/served", .{t.root});
        var program: []const u8 = "";
        for (try files.list(a, from)) |e| if (e.kind == .file) {
            const text = try files.read(a, try std.fmt.allocPrint(a, "{s}/{s}", .{ from, e.name }));
            if (eql(u8, e.name, "served.ray")) program = text else try files.write(try std.fmt.allocPrint(a, "{s}/{s}", .{ dir, e.name }), text);
        };
        const file = try at(a, "{s}/served.ray", dir);
        const said = try at(a, "{s}/said", dir);
        const given = try at(a, "{s}/given", dir);
        try files.write(given, "fee : 1.5\n");
        const journal = try at(a, "--journal={s}/journal", dir);
        const quiet = try Quiet.start(given, said);
        defer quiet.end();
        for (0..SERVED) |i| {
            try files.write(file, try std.mem.replaceOwned(u8, a, program, "EDITION", try std.fmt.allocPrint(a, "{d}", .{i})));
            const args: []const [:0]const u8 = if (i == 0) &.{ journal, "--releases", try at(a, "--forms={s}", dir), file } else &.{ "serve", serve.MAKE, journal, try at(a, "--templates={s}", dir), file };
            if (try command.run(args) != 0) return t.failed("raisin stay: {s} isn't served: {s}", .{ from, files.read(a, said) catch "" });
        }
    }

    // Standard input is from that file meanwhile, and all that is said goes to the other.
    const Quiet = struct {
        was: [3]c.fd_t,

        fn start(from: [:0]const u8, to: [:0]const u8) !Quiet {
            const in = c.open(from, .{ .ACCMODE = .RDONLY, .CLOEXEC = true });
            const out = c.open(to, .{ .ACCMODE = .WRONLY, .CREAT = true, .APPEND = true, .CLOEXEC = true }, @as(c.mode_t, 0o600));
            if (in < 0 or out < 0) return error.InputOutput;
            var q: Quiet = undefined;
            for (&q.was, 0.., [_]c.fd_t{ in, out, out }) |*w, i, fd| {
                w.* = c.fcntl(@intCast(i), c.F.DUPFD_CLOEXEC, @as(c_int, 10));
                _ = c.dup2(fd, @intCast(i));
            }
            _ = c.close(in);
            _ = c.close(out);
            return q;
        }
        fn end(q: Quiet) void {
            for (q.was, 0..) |fd, i| {
                _ = c.dup2(fd, @intCast(i));
                _ = c.close(fd);
            }
        }
    };

    pub fn current(w: *const Warm) bool {
        for (w.of) |s| if (!std.meta.eql(files.Stamp.of(s.path).ms, s.ms)) return false;
        return true;
    }
};

const ROUNDS = 12; // (3 s; more gain nothing)
const SERVED = 12;

pub fn run(a: Allocator, args: []const [:0]const u8) !i32 {
    const serves = args.len > 1 and eql(u8, args[0], SERVES);
    if (!able or args.len != @as(usize, if (serves) 2 else 1)) {
        files.put(2, if (able) "usage: raisin stay [--serves] SOCKET\n" else "raisin: stay is for Linux\n");
        return 2;
    }
    const path = args[args.len - 1];
    // (to be warm for a server's programs takes longer: until then, whoever asks does it itself)
    var fd: c.fd_t = if (serves) -1 else try listen(path);
    const own = try std.process.executablePathAlloc(files.io, a);
    const was = files.Stamp.of(own);
    var t = Tools{ .a = a, .root = try command.root(a), .engine = engine.Engine.init() };
    var warm = Warm.init(&t, serves) catch |e| {
        if (e != error.Failed) return e;
        files.put(2, t.why);
        return 1;
    };
    if (serves) fd = try listen(path);
    try copied(a);
    // (nobody waits for the copies)
    const none = c.Sigaction{ .handler = .{ .handler = c.SIG.IGN }, .mask = std.posix.sigemptyset(), .flags = 0 };
    _ = c.sigaction(.CHLD, &none, null);
    const parent = c.getppid();
    while (true) {
        // (not longer than who started it)
        files.waitFor(fd, std.posix.POLL.IN, 1000);
        if (c.getppid() != parent) return 0;
        const from = c.accept(fd, null, null);
        if (from < 0) continue;
        if (!warm.current() or files.Stamp.of(own).ms == null or files.Stamp.of(own).ms.? != was.ms.?) {
            // (raisin itself has changed. This one isn't answered, and does it itself)
            _ = c.close(from);
            if (serves) _ = c.close(fd);
            again(a, own, args, if (serves) null else fd);
        }
        const pid = c.fork();
        if (pid == 0) {
            _ = c.close(fd);
            const high = c.fcntl(from, c.F.DUPFD, @as(c_int, 100)); // (out of the way of the asker's files)
            _ = c.close(from);
            c._exit(@truncate(copy(&warm, own, high)));
        }
        _ = c.close(from);
    }
}

fn listen(path: []const u8) !c.fd_t {
    if (files.env(FD)) |x| return std.fmt.parseInt(c.fd_t, x, 10);
    var at: c.sockaddr.un = .{ .path = @splat(0) };
    if (path.len >= at.path.len) return error.NameTooLong;
    @memcpy(at.path[0..path.len], path);
    files.remove(path);
    const fd = c.socket(c.AF.UNIX, c.SOCK.STREAM | c.SOCK.NONBLOCK, 0);
    if (fd < 0 or c.bind(fd, @ptrCast(&at), @sizeOf(c.sockaddr.un)) != 0 or c.listen(fd, 128) != 0) return error.InputOutput;
    return fd;
}

// V8 has the system leave its memory out of a copy of the process (MADV_DONTFORK). Here it is to be there.
fn copied(a: Allocator) !void {
    const MADV_DOFORK = 11;
    var lines = std.mem.tokenizeScalar(u8, try files.system(a, "/proc/self/maps"), '\n');
    while (lines.next()) |l| {
        const dash = std.mem.indexOfScalar(u8, l, '-') orelse continue;
        const from = std.fmt.parseInt(usize, l[0..dash], 16) catch continue;
        const to = std.fmt.parseInt(usize, std.mem.sliceTo(l[dash + 1 ..], ' '), 16) catch continue;
        _ = std.os.linux.madvise(@ptrFromInt(from), to - from, MADV_DOFORK); // (not for the kernel's own, which refuses)
    }
}

// Starts anew, still listening to that.
fn again(a: Allocator, own: []const u8, args: []const [:0]const u8, listens: ?c.fd_t) noreturn {
    const program = a.dupeSentinel(u8, own, 0) catch @panic("no memory");
    const argv = [_:null]?[*:0]const u8{ program, STAY, args[0], if (args.len > 1) args[1] else null };
    if (listens) |fd| if (files.env(FD) == null) {
        var n: usize = 0;
        while (c.environ[n] != null) n += 1;
        const all = a.allocSentinel(?[*:0]u8, n + 1, null) catch @panic("no memory");
        for (all[0..n], 0..) |*to, i| to.* = c.environ[i];
        all[n] = std.fmt.allocPrintSentinel(a, FD ++ "={d}", .{fd}, 0) catch @panic("no memory");
        c.environ = all.ptr;
    };
    _ = c.execve(program, &argv, @ptrCast(c.environ));
    @panic("raisin stay: it can't start anew");
}

// In the copy: what was asked for.
fn copy(warm: *Warm, own: []const u8, from: c.fd_t) i32 {
    const a = std.heap.c_allocator;
    const args = take(a, own, from, warm.serves) catch return 1;
    command.warm = warm.tools;
    const status = command.run(args) catch |e| blk: {
        files.put(2, "raisin: ");
        files.put(2, files.why(e));
        files.put(2, "\n");
        break :blk 3;
    };
    const b = [1]u8{@truncate(@as(c_uint, @bitCast(status)))};
    _ = c.send(from, &b, 1, c.MSG.NOSIGNAL);
    return status;
}

fn take(a: Allocator, own: []const u8, from: c.fd_t, serves: bool) ![]const [:0]const u8 {
    var n: usize = 0;
    var v = [1]std.posix.iovec{.{ .base = @ptrCast(&n), .len = @sizeOf(usize) }};
    var control: Control = .{ .fds = @splat(-1) };
    var m = c.msghdr{ .name = null, .namelen = 0, .iov = &v, .iovlen = 1, .control = &control, .controllen = @sizeOf(Control), .flags = 0 };
    if (c.recvmsg(from, &m, 0) != @sizeOf(usize) or m.controllen < Control.size(3)) return error.Closed;
    const text = try a.alloc(u8, n);
    if (n == 0 or !whole(from, text) or text[n - 1] != 0) return error.Closed;
    var each = std.mem.splitScalar(u8, text[0 .. n - 1], 0);
    if (!eql(u8, each.next().?, own)) return error.Another; // (built elsewhere: not answered)
    const dir = each.next() orelse return error.Closed;
    if (c.chdir(@ptrCast(dir.ptr)) != 0) return error.FileNotFound;
    const args = try a.alloc([:0]const u8, try std.fmt.parseInt(usize, each.next() orelse return error.Closed, 10));
    for (args) |*x| x.* = @ptrCast(each.next() orelse return error.Closed);
    if (makes(args) and !(serves and control.fds[3] >= 0)) return error.Another; // (not warm for it)
    var env: std.ArrayList(?[*:0]u8) = .empty;
    while (each.next()) |x| if (x.len > 0) try env.append(a, @ptrCast(@constCast(x.ptr)));
    const all = try env.toOwnedSliceSentinel(a, null);
    c.environ = all.ptr;
    // (an Io of its own: what programs it starts get is the asker's too)
    const threaded = try a.create(std.Io.Threaded);
    const environ = std.process.Environ{ .block = .{ .slice = @ptrCast(all) } };
    threaded.* = .init(a, .{ .environ = environ });
    files.io = threaded.io();
    const map = try a.create(std.process.Environ.Map);
    map.* = try environ.createMap(a);
    files.environ = map;
    const given = control.fds[0..if (control.fds[3] < 0) 3 else 4];
    for (given, 0..) |fd, i| _ = c.dup2(fd, @intCast(i));
    for (given) |fd| if (fd >= given.len) {
        _ = c.close(fd);
    };
    const usual = c.Sigaction{ .handler = .{ .handler = c.SIG.DFL }, .mask = std.posix.sigemptyset(), .flags = 0 };
    _ = c.sigaction(.CHLD, &usual, null);
    // When the asker is gone, this process gets a signal that ends it. (Not the usual one, SIGIO, which Zig's Io takes)
    const linux = std.os.linux;
    const SETSIG = 10;
    _ = c.fcntl(from, SETSIG, @as(c_int, @intFromEnum(c.SIG.TERM)));
    _ = c.fcntl(from, c.F.SETOWN, c.getpid());
    const flags = c.fcntl(from, c.F.GETFL, @as(c_int, 0));
    _ = c.fcntl(from, c.F.SETFL, flags | @as(c_int, @bitCast(linux.O{ .ASYNC = true })));
    _ = c.fcntl(from, c.F.SETFD, @as(c_int, c.FD_CLOEXEC));
    const taken = [1]u8{TAKEN};
    if (c.send(from, &taken, 1, c.MSG.NOSIGNAL) != 1) return error.Closed; // (gone before that)
    return args;
}
