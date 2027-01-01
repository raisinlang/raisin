//! Rolling back a program while it is served, or putting another in its place
//! (EXTENSIONS.md, "Rolling back", "Upgrading a server"). `raisin serve
//! --rollback PROGRAM`, run beside the server, asks it to, over a Unix socket.
//! Another process that the server starts works that out while the program goes
//! on (release/back.ray, upgrade.ray), then asks for it to be paused, and
//! stopped, and makes the switch. The server then serves the release that is
//! current.
const std = @import("std");
const files = @import("files.zig");
const c = std.c;

const Allocator = std.mem.Allocator;
const gpa = std.heap.c_allocator;
const eql = std.mem.eql;
const after = @import("plain.zig").after;

/// A program that is to be served in place of another: the names are from dir.
pub const Upgrade = struct {
    program: []const u8,
    templates: []const u8 = "",
    descriptor: []const u8 = "", // "": the server's
    release: bool = false, // though it was rolled back
    dir: []const u8 = "",
    mode: []const u8 = "", // --mode's, or ""
    replay: bool = false,
    check: bool = false, // only say whether it could
    native: bool = false, // program is what raisin build --serve made
    // of several copies: what the program is made of at the one that was asked, which passed this on
    key: []const u8 = "",
    asked: []const u8 = "",
};

pub const Rollback = struct {
    option: []const u8, // --rollback, --rollback=check or --rollback=accept:LIST
    of: u32 = 0, // the release that is to go, if whoever asks says so
};

pub const What = union(enum) {
    rollback: Rollback,
    upgrade: Upgrade,
    // what the server in front of groups asks each (groups.zig):
    note, // which release runs? (release/together.ray's release_note)
    key: Upgrade, // the line that asks for this upgrade, for a server that may be on another machine
};

/// The server that is asked. All are called in a thread of live's own.
pub const Server = struct {
    /// How the process that does it is run (without the program that it is).
    begin: *const fn (*Server, Allocator, What) anyerror!Process,
    /// Before pause, and when the program goes on, or doesn't.
    waits: *const fn (*Server, bool) void,
    /// The process asks for the program to be paused: held(of) is to be called
    /// where it doesn't run, and ended after that; and then the program goes on.
    pause: *const fn (*Server, *Switch) void,
    /// In held: ends the program.
    stop: *const fn (*Server) anyerror!void,
    /// The program was stopped: serves the current release (that of what, if done), maybe
    /// as another program in this process, which says the rest to who asked (toldBy).
    again: *const fn (*Server, Allocator, *Switch, done: bool) anyerror!void,
    /// Another server is to do it (line: what is asked), and says the rest to that connection. false: this one is to.
    passes: *const fn (*Server, Allocator, line: []const u8, What, c.fd_t) anyerror!bool,
    /// Why begin or again failed, if that was error.Failed.
    why: []const u8 = "",
};

/// program: null: the one that runs.
pub const Process = struct { program: ?[]const u8 = null, args: []const []const u8 };

// The file that has the path of the socket.
fn fileOf(a: Allocator, journal: []const u8) ![]const u8 {
    return std.fmt.allocPrint(a, "{s}.releases/server", .{journal});
}

fn address(path: []const u8) !c.sockaddr.un {
    var at: c.sockaddr.un = .{ .path = @splat(0) };
    if (path.len >= at.path.len) return error.NameTooLong;
    @memcpy(at.path[0..path.len], path);
    return at;
}

fn socket() !c.fd_t {
    const fd = c.socket(c.AF.UNIX, c.SOCK.STREAM, 0);
    if (fd < 0) return error.InputOutput;
    _ = c.fcntl(fd, c.F.SETFD, @as(c_int, c.FD_CLOEXEC));
    return fd;
}

// ---- who asks

/// A connection to the server that runs the journal's program. null: there is none.
pub fn connect(a: Allocator, journal: []const u8) !?c.fd_t {
    const path = files.read(a, try fileOf(a, journal)) catch return null;
    const at = address(std.mem.trim(u8, path, " \n")) catch return null;
    const fd = try socket();
    if (c.connect(fd, @ptrCast(&at), @sizeOf(c.sockaddr.un)) == 0) return fd;
    _ = c.close(fd); // (it was killed)
    return null;
}

// ... or waits for it, if it is starting, or going over to another release: it has the journal's lock all the time.
fn connectSoon(a: Allocator, journal: []const u8) !?c.fd_t {
    const lock = try std.fmt.allocPrintSentinel(a, "{s}.lock", .{journal}, 0);
    for (0..WAITS) |_| {
        if (try connect(a, journal)) |fd| return fd;
        const fd = c.open(lock, .{ .ACCMODE = .RDWR, .CLOEXEC = true });
        if (fd < 0) return null;
        const free = c.flock(fd, c.LOCK.SH | c.LOCK.NB) == 0;
        _ = c.close(fd);
        if (free) return null;
        std.Io.sleep(files.io, .fromMilliseconds(50), .awake) catch {};
    }
    return null;
}

const WAITS = 200; // (10 s)

/// ... and returns what it says, and the status. null: there is none, or it ended before it had said all.
pub fn askText(a: Allocator, journal: []const u8, line: []const u8) !?Answer {
    const fd = try connectSoon(a, journal) orelse return null;
    defer _ = c.close(fd);
    files.put(fd, try std.mem.concat(a, u8, &.{ line, "\n" }));
    var all: std.ArrayList(u8) = .empty;
    var buf: [65536]u8 = undefined;
    while (true) {
        const n = c.read(fd, &buf, buf.len);
        if (n < 0 and std.posix.errno(n) == .INTR) continue;
        if (n <= 0) break;
        try all.appendSlice(a, buf[0..@intCast(n)]);
    }
    return Answer.of(all.items);
}

pub const Answer = struct {
    text: []const u8,
    status: i32,

    pub fn of(all: []const u8) ?Answer {
        const nul = std.mem.indexOfScalar(u8, all, 0) orelse return null;
        return .{ .text = all[0..nul], .status = std.fmt.parseInt(i32, std.mem.trim(u8, all[nul + 1 ..], " \n"), 10) catch return null };
    }
};

/// Has the server that runs the journal's program do it, and prints what it
/// says: the exit status. null: there is none.
pub fn ask(a: Allocator, journal: []const u8, line: []const u8) !?i32 {
    const fd = try connectSoon(a, journal) orelse return null;
    defer _ = c.close(fd);
    files.put(fd, try std.mem.concat(a, u8, &.{ line, "\n" }));
    var end: std.ArrayList(u8) = .empty; // the status, after a NUL
    var ending = false;
    var buf: [65536]u8 = undefined;
    while (true) {
        const n = c.read(fd, &buf, buf.len);
        if (n < 0 and std.posix.errno(n) == .INTR) continue;
        if (n <= 0) break;
        var data: []const u8 = buf[0..@intCast(n)];
        if (!ending) {
            const nul = std.mem.indexOfScalar(u8, data, 0) orelse data.len;
            files.put(1, data[0..nul]);
            ending = nul < data.len;
            data = data[@min(nul + 1, data.len)..];
        }
        if (ending) try end.appendSlice(a, data);
    }
    return std.fmt.parseInt(i32, std.mem.trim(u8, end.items, " \n"), 10) catch {
        files.put(2, "raisin: the server ended before it said how it went (its log says why)\n");
        return 1;
    };
}

// ---- the server's side

/// Takes requests, for as long as the server runs.
pub const Listener = struct {
    server: *Server,
    fd: c.fd_t,
    dir: []const u8, // the socket's
    file: []const u8,
    busy: std.atomic.Value(bool) = .init(false),

    pub fn start(a: Allocator, journal: []const u8, server: *Server) !*Listener {
        // (in a directory of its own: a socket's path is short, and only this
        // user may use it)
        const dir = try std.fmt.allocPrint(a, "{s}/raisin{d}-{x}", .{ files.env("TMPDIR") orelse "/tmp", c.getpid(), @as(u32, @truncate(@as(u64, @intCast(files.now())))) });
        if (c.mkdir(try a.dupeSentinel(u8, dir, 0), 0o700) != 0) return error.InputOutput;
        std.Io.Dir.cwd().createDirPath(files.io, try std.fmt.allocPrint(a, "{s}.releases", .{journal})) catch {};
        const path = try std.fmt.allocPrint(a, "{s}/rollback", .{dir});
        const at = try address(path);
        const fd = try socket();
        if (c.bind(fd, @ptrCast(&at), @sizeOf(c.sockaddr.un)) != 0 or c.listen(fd, 8) != 0) return error.InputOutput;
        const l = try a.create(Listener);
        l.* = .{ .server = server, .fd = fd, .dir = dir, .file = try fileOf(a, journal) };
        try files.write(l.file, try std.fmt.allocPrint(a, "{s}\n", .{path}));
        (try std.Thread.spawn(.{}, work, .{l})).detach();
        return l;
    }

    pub fn close(l: *Listener) void {
        files.remove(l.file);
        std.Io.Dir.cwd().deleteTree(files.io, l.dir) catch {};
    }

    fn work(l: *Listener) void {
        while (true) {
            const fd = c.accept(l.fd, null, null);
            if (fd < 0) {
                if (std.posix.errno(fd) != .INTR) std.Io.sleep(files.io, .fromMilliseconds(50), .awake) catch {};
                continue;
            }
            _ = c.fcntl(fd, c.F.SETFD, @as(c_int, c.FD_CLOEXEC));
            const t = std.Thread.spawn(.{}, one, .{ l, fd }) catch {
                _ = c.close(fd);
                continue;
            };
            t.detach();
        }
    }

    fn one(l: *Listener, fd: c.fd_t) void {
        defer _ = c.close(fd);
        var arena: std.heap.ArenaAllocator = .init(gpa);
        defer arena.deinit();
        const a = arena.allocator();
        const status = (l.answer(a, fd) catch |e| blk: {
            tell(a, fd, "raisin: {s}\n", .{if (e == error.Failed) l.server.why else files.why(e)});
            break :blk 1;
        }) orelse return;
        tell(a, fd, "\x00{d}\n", .{status});
    }

    // null: another server says the rest
    fn answer(l: *Listener, a: Allocator, fd: c.fd_t) !?i32 {
        const line, const what = question(a, fd) catch null orelse {
            tell(a, fd, "raisin: the server doesn't know what is asked: is it of another version?\n", .{});
            return 2;
        };
        if (try l.server.passes(l.server, a, line, what, fd)) return null;
        if (l.busy.swap(true, .acquire)) {
            tell(a, fd, "raisin: the program is being rolled back or upgraded already\n", .{});
            return 1;
        }
        defer l.busy.store(false, .release);
        var s = Switch{ .server = l.server, .a = a, .what = what, .to = fd };
        return try s.run();
    }

    // What is asked, a line.
    fn question(a: Allocator, fd: c.fd_t) !?struct { []const u8, What } {
        var text: std.ArrayList(u8) = .empty;
        while (std.mem.indexOfScalar(u8, text.items, '\n') == null) {
            if (text.items.len > 1 << 20) return null;
            const room = try text.addManyAsSlice(a, 4096);
            const n = c.read(fd, room.ptr, room.len);
            text.shrinkRetainingCapacity(text.items.len - room.len + @as(usize, @intCast(@max(n, 0))));
            if (n == 0 or n < 0 and std.posix.errno(n) != .INTR) return null;
        }
        const line = text.items[0..std.mem.indexOfScalar(u8, text.items, '\n').?];
        if (after(line, "--upgrade ")) |x| return .{ line, .{ .upgrade = try std.json.parseFromSliceLeaky(Upgrade, a, x, .{ .ignore_unknown_fields = true }) } };
        if (after(line, "--key ")) |x| return .{ line, .{ .key = try std.json.parseFromSliceLeaky(Upgrade, a, x, .{ .ignore_unknown_fields = true }) } };
        if (eql(u8, line, "--release?")) return .{ line, .note };
        const x = if (after(line, "--rollback ")) |x| try std.json.parseFromSliceLeaky(Rollback, a, x, .{ .ignore_unknown_fields = true }) else Rollback{ .option = line };
        if (!eql(u8, x.option, "--rollback") and !eql(u8, x.option, "--rollback=check")) {
            const list = after(x.option, "--rollback=accept:") orelse return null;
            for (list) |b| if (!std.ascii.isHex(b)) return null;
        }
        return .{ line, .{ .rollback = x } };
    }
};

fn since(at: i64) f64 {
    return @as(f64, @floatFromInt(files.now() - at)) / 1e9;
}

/// What the switch would have said to fd, by the program that took this one's place.
pub fn toldBy(a: Allocator, fd: c.fd_t, held_at: i64, status: i32) void {
    tell(a, fd, "The server goes on; it was paused for {d:.1} s.\n\x00{d}\n", .{ since(held_at), status });
    _ = c.close(fd);
}

/// Is this process at the other end too, as it passes on what another server is asked?
pub fn isOwn(fd: c.fd_t) bool {
    var who: extern struct { pid: c.pid_t, uid: c.uid_t, gid: c.gid_t } = undefined;
    var n: c.socklen_t = @sizeOf(@TypeOf(who));
    return c.getsockopt(fd, c.SOL.SOCKET, c.SO.PEERCRED, &who, &n) == 0 and who.pid == c.getpid();
}

pub fn tell(a: Allocator, fd: c.fd_t, comptime f: []const u8, args: anytype) void {
    files.put(fd, std.fmt.allocPrint(a, f, args) catch return); // (if nobody reads it any more, it goes on)
}

/// One of them, while it is made.
pub const Switch = struct {
    server: *Server,
    a: Allocator,
    what: What,
    to: c.fd_t, // who asked: is told how it goes
    asks: c.fd_t = -1, // from the process
    answers: c.fd_t = -1,
    pid: c.pid_t = 0,
    held_at: ?i64 = null, // when the program was paused
    mutex: std.Io.Mutex = .init,
    ended: bool = false, // (with mutex) is the program stopped, or the process gone?
    done: std.Io.Event = .unset,
    status: i32 = 0,
    stopped: bool = false,
    switched: bool = false, // and the process goes on: it has more to write and to say, which needs nobody to wait
    gone: std.atomic.Value(bool) = .init(false),

    fn run(s: *Switch) !i32 {
        const a = s.a;
        const process = try s.server.begin(s.server, a, s.what);
        var from: [2]c.fd_t = undefined;
        if (c.pipe(&from) != 0) return error.InputOutput;
        s.asks = from[0];
        defer _ = c.close(s.asks);
        _ = c.fcntl(from[0], c.F.SETFD, @as(c_int, c.FD_CLOEXEC));
        var in: [2]c.fd_t = undefined;
        if (c.pipe(&in) != 0) return error.InputOutput;
        s.answers = in[1];
        defer _ = c.close(s.answers);
        _ = c.fcntl(in[1], c.F.SETFD, @as(c_int, c.FD_CLOEXEC));
        s.pid = start(a, process, in[0], s.to, from[1]) catch |e| {
            _ = c.close(from[1]);
            _ = c.close(in[0]);
            return e;
        };
        _ = c.close(from[1]);
        _ = c.close(in[0]);
        // (whoever asked may give up, until the program is stopped)
        const watching = std.Thread.spawn(.{}, given_up, .{s}) catch null;
        // the first that it asks is to pause it
        const first = s.next();
        if (first == null) s.finish() else {
            if (!eql(u8, first.?, "pause")) return error.InvalidArgument;
            s.held_at = files.now();
            s.server.waits(s.server, true);
            s.server.pause(s.server, s);
            s.done.waitUncancelable(files.io);
            s.server.waits(s.server, false);
            const paused = since(s.held_at.?);
            if (s.switched) {
                const was = s.status;
                s.finish();
                s.status = @max(s.status, was);
            }
            tell(a, s.to, "The server goes on; it was paused for {d:.1} s.\n", .{paused});
        }
        s.gone.store(true, .release);
        if (watching) |t| t.join();
        return s.status;
    }

    /// Where the program doesn't run: until the process has made the switch (it says "done", or ends).
    /// error: there is nothing to serve any more.
    pub fn held(s: *Switch) !void {
        defer s.done.set(files.io);
        files.put(s.answers, "\n");
        while (s.next()) |what| {
            if (eql(u8, what, "stop")) {
                s.mutex.lockUncancelable(files.io);
                s.ended = true;
                s.mutex.unlock(files.io);
                if (s.server.stop(s.server)) |_| {
                    s.stopped = true;
                } else |e| {
                    s.say("raisin: {s}\n", .{if (e == error.Failed) s.server.why else files.why(e)});
                    _ = c.kill(s.pid, .KILL);
                }
            }
            files.put(s.answers, "\n");
            if (s.stopped and eql(u8, what, "done")) {
                s.switched = true;
                break;
            }
        }
        if (!s.switched) s.finish();
        if (!s.stopped) return;
        s.server.again(s.server, s.a, s, s.status == 0) catch |e| {
            tell(s.a, s.to, "raisin: {s}\n", .{if (e == error.Failed) s.server.why else files.why(e)});
            s.status = 1;
            return e;
        };
    }

    /// In place of held: it can't be made here any more.
    pub fn refused(s: *Switch, why: []const u8) void {
        defer s.done.set(files.io);
        s.say("raisin: {s}\n", .{why});
        s.mutex.lockUncancelable(files.io);
        if (!s.ended) _ = c.kill(s.pid, .KILL);
        s.ended = true;
        s.mutex.unlock(files.io);
        s.finish();
        s.status = 1;
    }

    /// To who asked.
    pub fn say(s: *Switch, comptime f: []const u8, args: anytype) void {
        tell(s.a, s.to, f, args);
    }

    // What the process asks; null: it has ended.
    fn next(s: *Switch) ?[]const u8 {
        var line: std.ArrayList(u8) = .empty;
        while (true) {
            var b: [1]u8 = undefined;
            const n = c.read(s.asks, &b, 1);
            if (n < 0 and std.posix.errno(n) == .INTR) continue;
            if (n <= 0) return null;
            if (b[0] == '\n') return line.items;
            line.append(s.a, b[0]) catch return null;
        }
    }

    fn finish(s: *Switch) void {
        var status: c_int = 0;
        while (c.waitpid(s.pid, &status, 0) < 0) if (std.posix.errno(-1) != .INTR) break;
        s.mutex.lockUncancelable(files.io);
        defer s.mutex.unlock(files.io);
        s.ended = true; // (there is no process to stop)
        const u: u32 = @bitCast(status);
        s.status = if (u & 0x7f == 0) @intCast(@min(2, (u >> 8) & 0xff)) else 1;
    }

    fn given_up(s: *Switch) void {
        while (!s.gone.load(.acquire)) {
            var p = [_]c.pollfd{.{ .fd = s.to, .events = c.POLL.IN, .revents = 0 }};
            if (c.poll(&p, 1, 50) <= 0) continue;
            var b: [64]u8 = undefined;
            if (c.recv(s.to, &b, b.len, c.MSG.DONTWAIT) > 0) continue;
            s.mutex.lockUncancelable(files.io);
            defer s.mutex.unlock(files.io);
            if (!s.ended) _ = c.kill(s.pid, .KILL);
            return;
        }
    }
};

// Starts a program: its standard input, output (errors too), and fd 3.
fn start(a: Allocator, process: Process, in: c.fd_t, out: c.fd_t, asks: c.fd_t) !c.pid_t {
    const args = process.args;
    const argv = try a.allocSentinel(?[*:0]const u8, args.len + 1, null);
    // (a native one may have no file: about.zig's become)
    const own = if (process.program) |x| try a.dupeSentinel(u8, x, 0) else if (@import("engine.zig").native) "/proc/self/exe" else try a.dupeSentinel(u8, try std.process.executablePathAlloc(files.io, a), 0);
    argv[0] = own;
    for (argv[1..], args) |*to, x| to.* = try a.dupeSentinel(u8, x, 0);
    const pid = c.fork();
    if (pid < 0) return error.InputOutput;
    if (pid > 0) return pid;
    // (only calls that may be made here; the three are above 3, or are moved there)
    var fds = [_]c.fd_t{ in, out, asks };
    for (&fds) |*fd| {
        fd.* = c.fcntl(fd.*, c.F.DUPFD_CLOEXEC, @as(c_int, 10));
        if (fd.* < 0) c._exit(127);
    }
    if (c.dup2(fds[0], 0) < 0 or c.dup2(fds[1], 1) < 0 or c.dup2(fds[1], 2) < 0 or c.dup2(fds[2], 3) < 0) c._exit(127);
    _ = c.execve(own, argv, c.environ);
    c._exit(127);
}
