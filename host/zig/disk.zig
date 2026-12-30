//! The answers to system/files.ray's questions, from the disk: each does one
//! thing to the system, and decides nothing. As host/diskfiles.mjs, but for
//! what only backups ask.
const std = @import("std");
const files = @import("files.zig");
const c = std.c;

const Allocator = std.mem.Allocator;
const Sha = std.crypto.hash.sha2.Sha256;
const Dir = std.Io.Dir;

pub fn hex(a: Allocator, data: []const u8) ![]const u8 {
    var h: [32]u8 = undefined;
    Sha.hash(data, &h, .{});
    return std.fmt.allocPrint(a, "{x}", .{h});
}

pub const Given = struct { name: []const u8, data: []const u8 };

pub const Disk = struct {
    logs: std.ArrayList(?c.fd_t) = .empty, // by id, from 1 on
    given: []const Given = &.{}, // contents that a program may have put in a file without seeing them

    /// The answer to question q: "+" and bytes, "-", or "!" and why not.
    pub fn answer(d: *Disk, a: Allocator, q: []const u8, request: []const u8) ![]const u8 {
        const nl = std.mem.indexOfScalar(u8, request, '\n') orelse request.len;
        const about = std.json.parseFromSliceLeaky(About, a, request[0..nl], .{ .ignore_unknown_fields = true }) catch |e|
            return std.fmt.allocPrint(a, "!{s}: a question that isn't understood ({s})", .{ q, @errorName(e) });
        var w = Work{ .d = d, .a = a, .q = about, .data = request[@min(nl + 1, request.len)..] };
        const said = w.do(q) catch |e| {
            if (e == error.OutOfMemory) return error.OutOfMemory;
            if (w.why) |x| return std.fmt.allocPrint(a, "!{s}", .{x});
            return std.fmt.allocPrint(a, "!{s}, {s} '{s}'", .{ files.why(e), q, about.path });
        };
        return if (said) |s| std.mem.concat(a, u8, &.{ "+", s }) else "-";
    }
};

const About = struct {
    path: []const u8 = "",
    to: []const u8 = "",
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
    const text = files.read(a, path) catch return "";
    const from = std.mem.lastIndexOf(u8, text, ") ") orelse return "";
    var words = std.mem.splitScalar(u8, text[from + 2 ..], ' ');
    for (0..19) |_| _ = words.next();
    return words.next() orelse "";
}

fn hostname(buf: *[256]u8) []const u8 {
    if (c.gethostname(buf, buf.len - 1) != 0) return "";
    buf[buf.len - 1] = 0;
    return std.mem.sliceTo(buf, 0);
}

const Question = enum { read, info, names, writable, whole, hash, write, copy, move, remove, make_dir, sync_dir, given, make, take, process, runs, now, wait, open, add, add_begin_sync, begin_sync, sync, cut, close };

const Work = struct {
    d: *Disk,
    a: Allocator,
    q: About,
    data: []const u8,
    why: ?[]const u8 = null, // of error.Refused

    fn refused(w: *Work, comptime f: []const u8, args: anytype) error{ Refused, OutOfMemory } {
        w.why = try std.fmt.allocPrint(w.a, f, args);
        return error.Refused;
    }

    fn log(w: *Work) !c.fd_t {
        const id = std.fmt.parseInt(usize, w.q.id, 10) catch 0;
        if (id == 0 or id > w.d.logs.items.len) return w.refused("there is no log {s}", .{w.q.id});
        return w.d.logs.items[id - 1] orelse w.refused("log {s} is closed", .{w.q.id});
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
        const q = w.q;
        const cwd = Dir.cwd();
        const what = std.meta.stringToEnum(Question, name) orelse return w.refused("{s}: only node host/run.mjs can do that yet", .{name});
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
                for (w.d.given) |g| {
                    if (!std.mem.eql(u8, g.name, q.key)) continue;
                    try w.put(q.to, &.{ w.data, g.data });
                    break;
                } else return w.refused("nothing was given as {s}", .{q.key});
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
                try w.d.logs.append(std.heap.c_allocator, fd);
                return try std.fmt.allocPrint(a, "{d}", .{w.d.logs.items.len});
            },
            // (synced when it is asked for: nothing here goes on meanwhile yet, as a server does)
            .add, .add_begin_sync => try writeAll(try w.log(), w.data, q.at),
            .begin_sync => {},
            .sync => try sync(try w.log()),
            .cut => {
                const fd = try w.log();
                if (try sizeOf(fd) <= q.size) return "";
                try check(c.ftruncate(fd, @intCast(q.size)));
                try sync(fd);
            },
            .close => {
                _ = c.close(try w.log());
                w.d.logs.items[(std.fmt.parseInt(usize, q.id, 10) catch unreachable) - 1] = null;
            },
        }
        return "";
    }
};
