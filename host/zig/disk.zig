//! The answers to the questions of system/files.ray, clock.ray and apart.ray:
//! each does one thing to the system, and decides nothing. As
//! host/diskfiles.mjs.
const std = @import("std");
const files = @import("files.zig");
const apart = @import("apart.zig");
const zones = @import("zones.zig");
const c = std.c;

const Allocator = std.mem.Allocator;
const gpa = std.heap.c_allocator;
const flate = std.compress.flate;
const Sha = std.crypto.hash.sha2.Sha256;
const Dir = std.Io.Dir;

pub fn hex(a: Allocator, data: []const u8) ![]const u8 {
    var h: [32]u8 = undefined;
    Sha.hash(data, &h, .{});
    return std.fmt.allocPrint(a, "{x}", .{h});
}

/// What runs a program apart (apart.zig).
pub const Runs = struct {
    apart: *const fn (*Runs, Allocator, *Disk, about: []const u8, text: []const u8, why: *[]const u8) anyerror![]const u8,
    callable: *const fn (*Runs, Allocator, *Disk, about: []const u8) anyerror!bool,
};

pub const Disk = struct {
    logs: std.ArrayList(?Log) = .empty, // by id, from 1 on
    given: std.StringArrayHashMapUnmanaged([]const u8) = .empty, // by hash: contents that a program names, without seeing them
    runs: ?*Runs = null,
    print: *const fn ([]const u8) void = noPrint, // what one says meanwhile
    server: ?*const fn ([]const u8) anyerror!void = null, // what runs a journal's program is to do that

    fn noPrint(_: []const u8) void {}

    /// Has data be known by its hash, which is returned, until forget.
    pub fn keep(d: *Disk, data: []const u8) ![]const u8 {
        var buf: [32]u8 = undefined;
        Sha.hash(data, &buf, .{});
        const name = std.fmt.bytesToHex(buf, .lower);
        const slot = try d.given.getOrPut(gpa, &name);
        if (!slot.found_existing) {
            slot.key_ptr.* = try gpa.dupe(u8, &name);
            slot.value_ptr.* = try gpa.dupe(u8, data);
        }
        return slot.key_ptr.*;
    }

    /// All but the first n that are there. (The names stay: they are short.)
    pub fn forget(d: *Disk, n: usize) void {
        while (d.given.count() > n) gpa.free(d.given.pop().?.value);
    }

    /// The answer to question q: "+" and bytes, "-", or "!" and why not.
    pub fn answer(d: *Disk, a: Allocator, q: []const u8, request: []const u8) ![]const u8 {
        const nl = std.mem.indexOfScalar(u8, request, '\n') orelse request.len;
        const about = if (std.mem.eql(u8, q, "apart")) About{} else std.json.parseFromSliceLeaky(About, a, request[0..nl], .{ .ignore_unknown_fields = true }) catch |e|
            return std.fmt.allocPrint(a, "!{s}: a question that isn't understood ({s})", .{ q, @errorName(e) });
        var w = Work{ .d = d, .a = a, .q = about, .about = request[0..nl], .data = request[@min(nl + 1, request.len)..] };
        const said = w.do(q) catch |e| {
            if (e == error.OutOfMemory) return error.OutOfMemory;
            if (w.why) |x| return std.fmt.allocPrint(a, "!{s}", .{x});
            return std.fmt.allocPrint(a, "!{s}, {s} '{s}'", .{ files.why(e), q, about.path orelse "" });
        };
        return if (said) |s| std.mem.concat(a, u8, &.{ "+", s }) else "-";
    }
};

const About = struct {
    path: ?[]const u8 = null,
    to: ?[]const u8 = null,
    dir: []const u8 = "",
    keys: []const []const u8 = &.{},
    files: []const struct { []const u8, apart.Ref } = &.{},
    second: i64 = 0,
    text: []const u8 = "",
    what: []const u8 = "",
    start: u64 = 0,
    end: ?i64 = null,
    parts: []const struct { []const u8, i64 } = &.{},
    private: bool = false,
    key: []const u8 = "",
    process: []const u8 = "",
    id: []const u8 = "",
    at: u64 = 0,
    size: u64 = 0,
    ms: u64 = 0,
};

fn check(n: anytype) !void {
    if (n < 0) return failure(c.errno(n));
}

fn failure(e: c.E) anyerror {
    return switch (e) {
        .NOENT => error.FileNotFound,
        .ACCES => error.AccessDenied,
        .PERM => error.PermissionDenied,
        .NOTDIR => error.NotDir,
        .ISDIR => error.IsDir,
        .NOSPC => error.NoSpaceLeft,
        .DQUOT => error.DiskQuota,
        .ROFS => error.ReadOnlyFileSystem,
        .EXIST => error.PathAlreadyExists,
        .FBIG => error.FileTooBig,
        .MFILE => error.ProcessFdQuotaExceeded,
        .INVAL => error.InvalidArgument,
        .BADF => error.BadFile,
        else => error.InputOutput,
    };
}

fn open(a: Allocator, path: []const u8, flags: c.O) !c.fd_t {
    while (true) {
        const fd = c.open(try a.dupeSentinel(u8, path, 0), flags, @as(c.mode_t, 0o666));
        if (fd >= 0) return fd;
        if (c.errno(fd) != .INTR) return failure(c.errno(fd));
    }
}

// null if there is none at path
fn opened(a: Allocator, path: []const u8) !?c.fd_t {
    return open(a, path, .{ .CLOEXEC = true }) catch |e| switch (e) {
        error.FileNotFound, error.NotDir => null,
        else => e,
    };
}

fn sizeOf(fd: c.fd_t) !u64 {
    const n = c.lseek(fd, 0, c.SEEK.END);
    try check(n);
    return @intCast(n);
}

// Reads buf full from byte `at` on; fewer if the file ends. Returns how many.
fn fill(fd: c.fd_t, buf: []u8, at: u64) !usize {
    var n: usize = 0;
    while (n < buf.len) {
        const k = c.pread(fd, buf[n..].ptr, buf.len - n, @intCast(at + n));
        if (k == 0) break;
        if (k < 0 and c.errno(k) == .INTR) continue;
        try check(k);
        n += @intCast(k);
    }
    return n;
}

fn writeAll(fd: c.fd_t, data: []const u8, at: u64) !void {
    var n: usize = 0;
    while (n < data.len) {
        const k = c.pwrite(fd, data[n..].ptr, data.len - n, @intCast(at + n));
        if (k < 0 and c.errno(k) == .INTR) continue;
        try check(k);
        n += @intCast(k);
    }
}

fn sync(fd: c.fd_t) !void {
    while (true) {
        const r = c.fsync(fd);
        if (r == 0) return;
        if (c.errno(r) != .INTR) return failure(c.errno(r));
    }
}

const Log = struct {
    fd: c.fd_t,
    syncer: ?*Syncer = null,
    waits: bool = false, // was something written that no sync began for?

    // Syncs what was written, while its writer goes on (or, if there can be no
    // thread for that, once it waits).
    fn begin(l: *Log) void {
        if (l.syncer == null) l.syncer = Syncer.start(l.fd) catch return;
        l.syncer.?.begin();
        l.waits = false;
    }
};

const Syncer = struct {
    fd: c.fd_t,
    thread: std.Thread = undefined,
    mutex: std.Io.Mutex = .init,
    more: std.Io.Condition = .init,
    did: std.Io.Condition = .init,
    asked: u64 = 0, // how often
    begun: u64 = 0, // up to which of those the sync that runs, or ran last, is for
    done: u64 = 0,
    failed: ?anyerror = null,
    ending: bool = false,

    fn start(fd: c.fd_t) !*Syncer {
        const s = try gpa.create(Syncer);
        s.* = .{ .fd = fd };
        errdefer gpa.destroy(s);
        s.thread = try std.Thread.spawn(.{}, work, .{s});
        return s;
    }

    fn begin(s: *Syncer) void {
        s.mutex.lockUncancelable(files.io);
        defer s.mutex.unlock(files.io);
        s.asked += 1;
        s.more.signal(files.io);
    }

    // Returns once all that was written is on disk.
    fn wait(s: *Syncer) !void {
        s.mutex.lockUncancelable(files.io);
        defer s.mutex.unlock(files.io);
        while (s.done < s.asked and s.failed == null) s.did.waitUncancelable(files.io, &s.mutex);
        if (s.failed) |e| return e;
    }

    fn end(s: *Syncer) void {
        s.mutex.lockUncancelable(files.io);
        s.ending = true;
        s.more.signal(files.io);
        s.mutex.unlock(files.io);
        s.thread.join();
        gpa.destroy(s);
    }

    fn work(s: *Syncer) void {
        s.mutex.lockUncancelable(files.io);
        defer s.mutex.unlock(files.io);
        while (true) {
            while (s.begun == s.asked and !s.ending) s.more.waitUncancelable(files.io, &s.mutex);
            if (s.begun == s.asked) return;
            s.begun = s.asked;
            s.mutex.unlock(files.io);
            const got = sync(s.fd);
            s.mutex.lockUncancelable(files.io);
            if (got) |_| s.done = s.begun else |e| s.failed = e;
            s.did.signal(files.io);
        }
    }
};

/// The bytes from start up to end of the file at path, or null if it isn't there.
pub fn part(a: Allocator, path: []const u8, start: u64, end: ?u64) !?[]u8 {
    const fd = try opened(a, path) orelse return null;
    defer _ = c.close(fd);
    const last = @min(end orelse std.math.maxInt(u64), try sizeOf(fd));
    const buf = try a.alloc(u8, last -| start);
    return buf[0..try fill(fd, buf, start)];
}

// When the process began, by which another with the same number is told from
// it ("" if the system doesn't say).
fn startOf(a: Allocator, pid: i64) []const u8 {
    const path = std.fmt.allocPrint(a, "/proc/{d}/stat", .{pid}) catch return "";
    const fd = (opened(a, path) catch return "") orelse return "";
    defer _ = c.close(fd);
    var buf: [4096]u8 = undefined; // (the system makes it as it is read, and says that it is empty)
    const text = buf[0 .. fill(fd, &buf, 0) catch return ""];
    const from = std.mem.lastIndexOf(u8, text, ") ") orelse return "";
    var words = std.mem.splitScalar(u8, text[from + 2 ..], ' ');
    for (0..19) |_| _ = words.next();
    return a.dupe(u8, words.next() orelse "") catch "";
}

fn hostname(buf: *[256]u8) []const u8 {
    if (c.gethostname(buf, buf.len - 1) != 0) return "";
    buf[buf.len - 1] = 0;
    return std.mem.sliceTo(buf, 0);
}

const Question = enum { read, info, names, writable, whole, hash, write, copy, move, remove, make_dir, sync_dir, given, make, take, process, runs, now, wait, open, add, add_begin_sync, begin_sync, sync, cut, close, pack, unpack, utc, local_time, second_of, take_in, take_part, give, put_out, apart, callable, cwd, ms, say, server };

const Work = struct {
    d: *Disk,
    a: Allocator,
    q: About,
    about: []const u8,
    data: []const u8,
    why: ?[]const u8 = null, // of error.Refused

    fn refused(w: *Work, comptime f: []const u8, args: anytype) error{ Refused, OutOfMemory } {
        w.why = try std.fmt.allocPrint(w.a, f, args);
        return error.Refused;
    }

    fn log(w: *Work) !*Log {
        const id = std.fmt.parseInt(usize, w.q.id, 10) catch 0;
        if (id == 0 or id > w.d.logs.items.len) return w.refused("there is no log {s}", .{w.q.id});
        if (w.d.logs.items[id - 1]) |*l| return l;
        return w.refused("log {s} is closed", .{w.q.id});
    }

    fn put(w: *Work, path: []const u8, parts: []const []const u8) !void {
        const fd = try open(w.a, path, .{ .ACCMODE = .WRONLY, .CREAT = true, .TRUNC = true, .CLOEXEC = true });
        defer _ = c.close(fd);
        var at: u64 = 0;
        for (parts) |p| {
            try writeAll(fd, p, at);
            at += p.len;
        }
        try sync(fd);
    }

    fn do(w: *Work, name: []const u8) !?[]const u8 {
        const a = w.a;
        const q = .{ .path = w.q.path orelse "", .to = w.q.to orelse "", .start = w.q.start, .end = w.q.end, .parts = w.q.parts, .private = w.q.private, .key = w.q.key, .process = w.q.process, .id = w.q.id, .at = w.q.at, .size = w.q.size, .ms = w.q.ms };
        const cwd = Dir.cwd();
        const what = std.meta.stringToEnum(Question, name) orelse return w.refused("{s}: a question that isn't known", .{name});
        switch (what) {
            .read => return try part(a, q.path, q.start, if (q.end) |e| @intCast(@max(0, e)) else null),
            .info => {
                const s = files.stat(q.path) orelse return null;
                const kind = switch (s.kind) {
                    .file => "file",
                    .directory => "dir",
                    else => "other",
                };
                const ms = @as(f64, @floatFromInt(s.mtime.nanoseconds)) / 1e6;
                return try std.fmt.allocPrint(a, "{s} {d} {d} {d}", .{ kind, s.size, ms, s.inode });
            },
            .names => {
                var dir = cwd.openDir(files.io, q.path, .{ .iterate = true }) catch |e| return if (e == error.FileNotFound) null else e;
                defer dir.close(files.io);
                var out: std.ArrayList(u8) = .empty;
                var it = dir.iterate();
                while (try it.next(files.io)) |e| {
                    if (out.items.len > 0) try out.append(a, 0);
                    try out.appendSlice(a, e.name);
                }
                return out.items;
            },
            .writable => {
                cwd.access(files.io, q.path, .{ .write = true }) catch |e| switch (e) {
                    error.AccessDenied, error.PermissionDenied, error.ReadOnlyFileSystem => return null,
                    else => return e,
                };
                return "";
            },
            .whole => {
                const fd = try opened(a, q.path) orelse return null;
                defer _ = c.close(fd);
                const size = try sizeOf(fd);
                var step: u64 = 1 << 16;
                while (true) : (step *= 16) {
                    const from = size -| step;
                    const buf = try a.alloc(u8, size - from);
                    const nl = std.mem.lastIndexOfScalar(u8, buf[0..try fill(fd, buf, from)], '\n');
                    if (nl) |n| return try std.fmt.allocPrint(a, "{d}", .{from + n + 1});
                    if (from == 0) return "0";
                }
            },
            .hash => {
                const fd = try opened(a, q.path) orelse return null;
                defer _ = c.close(fd);
                var h: Sha = .init(.{});
                const buf = try a.alloc(u8, 1 << 20);
                var at = q.start;
                const end: u64 = @intCast(@max(0, q.end orelse 0));
                while (at < end) {
                    const n = try fill(fd, buf[0..@min(buf.len, end - at)], at);
                    if (n == 0) return null;
                    h.update(buf[0..n]);
                    at += n;
                }
                var out: [32]u8 = undefined;
                h.final(&out);
                return try std.fmt.allocPrint(a, "{x}", .{out});
            },
            .write => try w.put(q.path, &.{w.data}),
            .copy => {
                const to = try open(a, q.to, .{ .ACCMODE = .WRONLY, .CREAT = true, .TRUNC = true, .CLOEXEC = true });
                defer _ = c.close(to);
                var at: u64 = 0;
                const buf = try a.alloc(u8, 1 << 20);
                for (q.parts) |p| {
                    const path, const most = p;
                    const from = try opened(a, path) orelse return null;
                    defer _ = c.close(from);
                    const size: u64 = if (most < 0) try sizeOf(from) else @intCast(most);
                    var n: u64 = 0;
                    while (n < size) {
                        const k = try fill(from, buf[0..@min(buf.len, size - n)], n);
                        if (k == 0) return w.refused("{s} is shorter than it was", .{path});
                        try writeAll(to, buf[0..k], at);
                        n += k;
                        at += k;
                    }
                }
                try sync(to);
            },
            .move => try files.rename(q.path, q.to),
            .remove => {
                if (files.stat(q.path)) |s| if (s.kind == .directory) {
                    try cwd.deleteTree(files.io, q.path);
                    return "";
                };
                try cwd.deleteFile(files.io, q.path);
            },
            .make_dir => try check(c.mkdir(try a.dupeSentinel(u8, q.path, 0), if (q.private) 0o700 else 0o777)),
            .sync_dir => {
                const fd = open(a, q.path, .{ .CLOEXEC = true }) catch |e| return if (e == error.AccessDenied or e == error.PermissionDenied) "" else e;
                defer _ = c.close(fd);
                sync(fd) catch |e| switch (e) { // (not every system can)
                    error.InvalidArgument, error.IsDir, error.PermissionDenied, error.AccessDenied, error.BadFile => {},
                    else => return e,
                };
            },
            .given => {
                const data = w.d.given.get(q.key) orelse return w.refused("nothing was given as {s}", .{q.key});
                try w.put(q.to, &.{ w.data, data });
            },
            // (whole at once: who finds it can read what it has)
            .make => {
                const mine = try std.fmt.allocPrint(a, "{s}.{d}.tmp", .{ q.path, c.getpid() });
                try files.write(mine, w.data);
                defer files.remove(mine);
                cwd.hardLink(mine, cwd, q.path, files.io, .{}) catch |e| {
                    if (e == error.PathAlreadyExists) return null;
                    if (e != error.PermissionDenied and e != error.LinkQuotaExceeded and e != error.OperationUnsupported) return e;
                    // (a disk without links)
                    cwd.writeFile(files.io, .{ .sub_path = q.path, .data = w.data, .flags = .{ .exclusive = true } }) catch |x|
                        return if (x == error.PathAlreadyExists) null else x;
                };
            },
            .take => files.rename(q.path, q.to) catch |e| return if (e == error.FileNotFound) null else e,
            .process => {
                var buf: [256]u8 = undefined;
                const pid = c.getpid();
                return std.mem.trim(u8, try std.fmt.allocPrint(a, "{s} {d} {s}", .{ hostname(&buf), pid, startOf(a, pid) }), " ");
            },
            // (one of another machine: for all that is known, it does)
            .runs => {
                var words = std.mem.splitScalar(u8, q.process, ' ');
                var buf: [256]u8 = undefined;
                if (!std.mem.eql(u8, words.first(), hostname(&buf))) return "";
                const pid = std.fmt.parseInt(c.pid_t, words.next() orelse return "", 10) catch return "";
                const r = c.kill(pid, @enumFromInt(0));
                if (r != 0 and c.errno(r) != .PERM) return null;
                return if (std.mem.eql(u8, startOf(a, pid), words.next() orelse "")) "" else null;
            },
            .now => return try std.fmt.allocPrint(a, "{d}", .{@divFloor(files.now(), std.time.ns_per_s)}),
            .wait => try std.Io.sleep(files.io, .fromMilliseconds(@intCast(q.ms)), .awake),
            .open => {
                const fd = try open(a, q.path, .{ .ACCMODE = .RDWR, .CREAT = true, .CLOEXEC = true });
                try w.d.logs.append(gpa, .{ .fd = fd });
                return try std.fmt.allocPrint(a, "{d}", .{w.d.logs.items.len});
            },
            .add => {
                const l = try w.log();
                l.waits = true;
                try writeAll(l.fd, w.data, q.at);
            },
            .add_begin_sync => {
                const l = try w.log();
                l.waits = true;
                try writeAll(l.fd, w.data, q.at);
                l.begin();
            },
            .begin_sync => (try w.log()).begin(),
            .sync => {
                const l = try w.log();
                if (l.waits and l.syncer != null) l.begin();
                if (l.syncer) |x| try x.wait() else try sync(l.fd);
            },
            .cut => {
                const fd = (try w.log()).fd;
                if (try sizeOf(fd) <= q.size) return "";
                try check(c.ftruncate(fd, @intCast(q.size)));
                try sync(fd);
            },
            .close => {
                const l = try w.log();
                if (l.syncer) |x| x.end();
                _ = c.close(l.fd);
                w.d.logs.items[(std.fmt.parseInt(usize, q.id, 10) catch unreachable) - 1] = null;
            },
            .pack => return w.pack(),
            .unpack => return try w.unpack(),
            .utc => {
                const ms = @divFloor(files.now(), std.time.ns_per_ms);
                const t = Civil.of(@divFloor(ms, 1000));
                return try std.fmt.allocPrint(a, "{f}T{f}.{d:0>3}Z", .{ t.date(), t.clock(), @as(u64, @intCast(@mod(ms, 1000))) });
            },
            .local_time => {
                const t = Civil.of(w.q.second + localOffset(w.q.second));
                return try std.fmt.allocPrint(a, "{f} {f}", .{ t.date(), t.clock() });
            },
            .second_of => return try std.fmt.allocPrint(a, "{d}", .{Civil.parse(w.q.text) orelse return null}),
            .take_in => return try w.d.keep(files.read(a, q.path) catch return null),
            .take_part => return try w.d.keep(try (try w.ask(apart.Ref)).contents(a, w.d)),
            .give => return try w.d.keep(w.data),
            .put_out => {
                const all = try a.alloc(files.Output, w.q.files.len);
                for (all, w.q.files) |*f, x| f.* = .{ .path = x[0], .data = try x[1].contents(a, w.d) };
                return files.writeAll(a, all);
            },
            .apart => {
                var why: []const u8 = "";
                return (w.d.runs orelse return w.refused("no programs are run here", .{})).apart(w.d.runs.?, a, w.d, w.about, w.data, &why) catch |e|
                    return if (e == error.Failed) w.refused("{s}", .{why}) else e;
            },
            .callable => if (!try w.d.runs.?.callable(w.d.runs.?, a, w.d, w.about)) return null,
            .cwd => return try std.process.currentPathAlloc(files.io, a),
            .ms => return try std.fmt.allocPrint(a, "{d}", .{@divFloor(std.Io.Clock.awake.now(files.io).nanoseconds, std.time.ns_per_ms)}),
            .say => w.d.print(w.data),
            .server => (w.d.server orelse return w.refused("nothing runs the program", .{}))(w.q.what) catch |e|
                return if (e == error.Gone) w.refused("what runs the program has gone", .{}) else e,
        }
        return "";
    }

    fn ask(w: *Work, T: type) !T {
        return std.json.parseFromSliceLeaky(T, w.a, w.about, .{ .ignore_unknown_fields = true });
    }

    // DIR/<key>.gz: contents, by the hash that they have before they are compressed
    fn pack(w: *Work) !?[]const u8 {
        const a = w.a;
        const to = w.q.to.?;
        const data = if (w.q.path) |path| blk: {
            const end: ?u64 = if (w.q.end orelse 0 < 0) null else @intCast(w.q.end orelse 0);
            const got = try part(a, path, w.q.start, end) orelse return null;
            if (end) |e| if (got.len < e - w.q.start) return w.refused("{s} is shorter than it was", .{path});
            break :blk got;
        } else w.data;
        const key = try hex(a, data);
        const path = try std.fs.path.join(a, &.{ std.fs.path.dirname(to) orelse ".", try std.fmt.allocPrint(a, "{s}.gz", .{key}) });
        if (!files.exists(path)) {
            var out: std.Io.Writer.Allocating = try .initCapacity(a, data.len / 4 + 1024);
            var x = try flate.Compress.init(&out.writer, try a.alloc(u8, flate.max_window_len), .gzip, .default);
            try x.writer.writeAll(data);
            try x.finish();
            try w.put(to, &.{out.written()});
        }
        return try std.fmt.allocPrint(a, "{s} {d}", .{ key, std.mem.countScalar(u8, data, '\n') });
    }

    // The contents of all of keys, their first `end` bytes: the answer, or
    // written to the file `to`, and synced.
    fn unpack(w: *Work) ![]const u8 {
        const a = w.a;
        const end: u64 = if (w.q.end) |e| @intCast(@max(0, e)) else std.math.maxInt(u64);
        const fd: ?c.fd_t = if (w.q.to) |to| try open(a, to, .{ .ACCMODE = .WRONLY, .CREAT = true, .TRUNC = true, .CLOEXEC = true }) else null;
        defer if (fd) |f| {
            _ = c.close(f);
        };
        var out: std.ArrayList(u8) = .empty;
        var at: u64 = 0;
        var arena: std.heap.ArenaAllocator = .init(gpa);
        defer arena.deinit();
        for (w.q.keys) |key| {
            if (at >= end) break;
            _ = arena.reset(.retain_capacity);
            const own = arena.allocator();
            const path = try std.fs.path.join(a, &.{ w.q.dir, try std.fmt.allocPrint(a, "{s}.gz", .{key}) });
            const all = unzip(own, path) catch |e| return w.refused("the backup is damaged: {s}: {s}", .{ path, if (e == error.ReadFailed) "it can't be unpacked" else files.why(e) });
            if (!std.mem.eql(u8, try hex(own, all), key)) return w.refused("the backup is damaged: {s} has other contents than it had", .{path});
            const data = all[0..@min(all.len, end - at)];
            if (fd) |f| try writeAll(f, data, at) else try out.appendSlice(a, data);
            at += data.len;
        }
        if (fd) |f| try sync(f);
        return out.items;
    }
};

fn unzip(a: Allocator, path: []const u8) ![]const u8 {
    var in: std.Io.Reader = .fixed(try files.read(a, path));
    var x = flate.Decompress.init(&in, .gzip, try a.alloc(u8, flate.max_window_len));
    return x.reader.allocRemaining(a, .unlimited);
}

fn localOffset(second: i64) i64 {
    var q: [64]u8 = undefined;
    var buf: [256]u8 = undefined;
    const said = zones.answer(&buf, std.fmt.bufPrint(&q, "zone Local {d}", .{second}) catch unreachable) orelse return 0;
    return std.fmt.parseInt(i64, std.mem.sliceTo(said, ' '), 10) catch 0;
}

// A time as people write it.
pub const Civil = struct {
    year: i64,
    month: u8,
    day: u8,
    hour: u8,
    minute: u8,
    second: u8,

    const Date = struct {
        t: Civil,
        pub fn format(d: Date, w: *std.Io.Writer) !void {
            try w.print("{d:0>4}-{d:0>2}-{d:0>2}", .{ @as(u64, @intCast(d.t.year)), d.t.month, d.t.day });
        }
    };
    const Clock = struct {
        t: Civil,
        pub fn format(d: Clock, w: *std.Io.Writer) !void {
            try w.print("{d:0>2}:{d:0>2}:{d:0>2}", .{ d.t.hour, d.t.minute, d.t.second });
        }
    };
    pub fn date(t: Civil) Date {
        return .{ .t = t };
    }
    pub fn clock(t: Civil) Clock {
        return .{ .t = t };
    }

    pub fn of(second: i64) Civil {
        const s: std.time.epoch.EpochSeconds = .{ .secs = @intCast(@max(0, second)) };
        const y = s.getEpochDay().calculateYearDay();
        const m = y.calculateMonthDay();
        const d = s.getDaySeconds();
        return .{ .year = y.year, .month = m.month.numeric(), .day = m.day_index + 1, .hour = d.getHoursIntoDay(), .minute = d.getMinutesIntoHour(), .second = d.getSecondsIntoMinute() };
    }

    // The second since 1970 that "2026-12-24T14:05:00" says, with ".123" or
    // not, and "Z", "+01:00" or nothing (this machine's zone); null: none.
    pub fn parse(text: []const u8) ?i64 {
        if (text.len < 19 or text[4] != '-' or text[7] != '-' or text[10] != 'T' or text[13] != ':' or text[16] != ':') return null;
        const y = number(text[0..4]) orelse return null;
        const m = number(text[5..7]) orelse return null;
        const d = number(text[8..10]) orelse return null;
        const h = number(text[11..13]) orelse return null;
        const min = number(text[14..16]) orelse return null;
        const s = number(text[17..19]) orelse return null;
        if (y < 1970 or m < 1 or m > 12 or d < 1 or h > 23 or min > 59 or s > 59) return null;
        const leap = @mod(y, 4) == 0 and (@mod(y, 100) != 0 or @mod(y, 400) == 0);
        const months = [_]i64{ 31, if (leap) 29 else 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31 };
        if (d > months[@intCast(m - 1)]) return null;
        var days: i64 = d - 1 + 365 * (y - 1970) + @divFloor(y - 1969, 4) - @divFloor(y - 1901, 100) + @divFloor(y - 1601, 400);
        for (months[0..@intCast(m - 1)]) |n| days += n;
        const at = days * 86400 + h * 3600 + min * 60 + s;
        var rest = text[19..];
        if (rest.len > 0 and rest[0] == '.') {
            var i: usize = 1;
            while (i < rest.len and std.ascii.isDigit(rest[i])) i += 1;
            rest = rest[i..];
        }
        if (rest.len == 0) return at - localOffset(at - localOffset(at));
        if (std.mem.eql(u8, rest, "Z")) return at;
        if (rest.len != 6 or rest[3] != ':' or (rest[0] != '+' and rest[0] != '-')) return null;
        const off = (number(rest[1..3]) orelse return null) * 3600 + (number(rest[4..6]) orelse return null) * 60;
        return if (rest[0] == '+') at - off else at + off;
    }

    fn number(s: []const u8) ?i64 {
        for (s) |ch| if (!std.ascii.isDigit(ch)) return null;
        return std.fmt.parseInt(i64, s, 10) catch null;
    }
};
