//! Files, for programs and for the host itself.
const std = @import("std");

const builtin = @import("builtin");
const Dir = std.Io.Dir;
const Allocator = std.mem.Allocator;

/// Set by main, once, before anything else here is used.
pub var io: std.Io = undefined;
pub var environ: *const std.process.Environ.Map = undefined;

pub fn env(name: []const u8) ?[]const u8 {
    return environ.get(name);
}

/// Nanoseconds since 1970-01-01 UTC.
pub fn now() i64 {
    return @intCast(std.Io.Clock.real.now(io).nanoseconds);
}

pub fn read(a: Allocator, path: []const u8) ![]u8 {
    return Dir.cwd().readFileAlloc(io, path, a, .unlimited);
}

/// A large file that isn't changed, only replaced, such as a native program: it takes no memory of its own.
pub fn mapped(a: Allocator, path: []const u8) ![]const u8 {
    const fd = std.c.open(try a.dupeSentinel(u8, path, 0), .{ .ACCMODE = .RDONLY, .CLOEXEC = true }, @as(std.c.mode_t, 0));
    if (fd < 0) return error.FileNotFound;
    defer _ = std.c.close(fd);
    const size = (stat(path) orelse return error.FileNotFound).size;
    if (size == 0) return "";
    const got = try std.posix.mmap(null, size, .{ .READ = true }, .{ .TYPE = .SHARED }, fd, 0);
    if (maps_n < maps.len) {
        maps[maps_n] = got;
        maps_n += 1;
    }
    return got;
}

var maps: [16][]align(std.heap.page_size_min) u8 = undefined;
var maps_n: usize = 0;

/// Those files aren't read for now: this process is to have none of their pages. (By the program's thread, as mapped.)
pub fn unread() void {
    for (maps[0..maps_n]) |x| _ = std.c.madvise(x.ptr, x.len, std.c.MADV.DONTNEED);
}

/// Notes for `raisin watch` (saves.zig) that a program is made of that file.
pub fn seen(a: Allocator, path: []const u8) void {
    const to = env("RAISIN_SEEN") orelse return;
    const fd = std.c.open(a.dupeSentinel(u8, to, 0) catch return, .{ .ACCMODE = .WRONLY, .CREAT = true, .APPEND = true, .CLOEXEC = true }, @as(std.c.mode_t, 0o600));
    if (fd < 0) return;
    defer _ = std.c.close(fd);
    put(fd, std.fmt.allocPrint(a, "{s}\n", .{resolve(a, path) catch return}) catch return);
}

/// A file of the system's, in /proc or /sys: those say that they are empty, which read believes.
pub fn system(a: Allocator, path: []const u8) ![]u8 {
    const fd = std.c.open(try a.dupeSentinel(u8, path, 0), .{ .ACCMODE = .RDONLY, .CLOEXEC = true }, @as(std.c.mode_t, 0));
    if (fd < 0) return error.FileNotFound;
    defer _ = std.c.close(fd);
    var out: std.ArrayList(u8) = .empty;
    while (true) {
        try out.ensureUnusedCapacity(a, 1 << 12);
        const n = std.c.read(fd, out.unusedCapacitySlice().ptr, out.unusedCapacitySlice().len);
        if (n < 0) return error.InputOutput;
        if (n == 0) return out.items;
        out.items.len += @intCast(n);
    }
}

pub fn write(path: []const u8, data: []const u8) !void {
    return Dir.cwd().writeFile(io, .{ .sub_path = path, .data = data });
}

pub fn stat(path: []const u8) ?Dir.Stat {
    return Dir.cwd().statFile(io, path, .{}) catch null;
}

pub fn exists(path: []const u8) bool {
    return stat(path) != null;
}

pub fn remove(path: []const u8) void {
    Dir.cwd().deleteFile(io, path) catch {};
}

pub fn rename(from: []const u8, to: []const u8) !void {
    return Dir.cwd().rename(from, Dir.cwd(), to, io);
}

/// Whole, or not at all; false if it can't be written.
pub fn replace(a: Allocator, path: []const u8, data: []const u8) bool {
    const temp = std.fmt.allocPrint(a, "{s}.{d}.tmp", .{ path, std.c.getpid() }) catch return false;
    if (std.fs.path.dirname(path)) |d| Dir.cwd().createDirPath(io, d) catch return false;
    if (write(temp, data)) |_| {
        if (rename(temp, path)) |_| return true else |_| {}
    } else |_| {}
    remove(temp);
    return false;
}

/// The absolute path, without "." and "..".
pub fn resolve(a: Allocator, path: []const u8) ![]const u8 {
    const cwd = try std.process.currentPathAlloc(io, a);
    return std.fs.path.resolve(a, &.{ cwd, path });
}

/// All of data, to an open file.
pub fn put(fd: std.posix.fd_t, data: []const u8) void {
    const f = std.Io.File{ .handle = fd, .flags = .{ .nonblocking = false } };
    var rest = data;
    while (rest.len > 0) {
        const n = std.c.write(f.handle, rest.ptr, rest.len);
        if (n > 0) {
            rest = rest[@intCast(n)..];
            continue;
        }
        switch (std.posix.errno(n)) {
            .INTR => {},
            // (a pipe whose reader is slow, and that others made non-blocking)
            .AGAIN => wait(fd, std.posix.POLL.OUT),
            else => return, // (nobody reads it any more)
        }
    }
}

/// Until there is something to read from fd, or room to write.
pub fn wait(fd: std.posix.fd_t, events: i16) void {
    waitFor(fd, events, -1);
}

/// ... or for so many ms. (fd -1: only that)
pub fn waitFor(fd: std.posix.fd_t, events: i16, ms: c_int) void {
    var p = [_]std.posix.pollfd{.{ .fd = fd, .events = events, .revents = 0 }};
    _ = std.c.poll(&p, 1, ms);
}

/// Why, as Node words it (a program can be told, and prints it).
pub fn why(e: anyerror) []const u8 {
    return switch (e) {
        error.FileNotFound => "ENOENT: no such file or directory",
        error.AccessDenied => "EACCES: permission denied",
        error.PermissionDenied => "EPERM: operation not permitted",
        error.NotDir => "ENOTDIR: not a directory",
        error.IsDir => "EISDIR: illegal operation on a directory",
        error.NoSpaceLeft => "ENOSPC: no space left on device",
        error.DiskQuota => "EDQUOT: disk quota exceeded",
        error.ReadOnlyFileSystem => "EROFS: read-only file system",
        error.PathAlreadyExists => "EEXIST: file already exists",
        error.NameTooLong => "ENAMETOOLONG: name too long",
        error.SymLinkLoop => "ELOOP: too many symbolic links encountered",
        error.FileTooBig => "EFBIG: file too large",
        error.FileBusy => "ETXTBSY: text file is busy",
        error.InputOutput => "EIO: i/o error",
        error.ProcessFdQuotaExceeded => "EMFILE: too many open files",
        error.BrokenPipe => "EPIPE: broken pipe",
        else => @errorName(e),
    };
}

/// A file to be added to or cut, rather than written: the path that the
/// program gives write_file for it is "\0a\0" + path (data is added at its
/// end) or "\0c" + size + "\0" + path (it is cut back to size bytes): files
/// that the program writes a line at a time (compiler/ext/reactive.ray,
/// _r_write_files).
pub const Named = struct { path: []const u8, op: enum { whole, add, cut } = .whole, size: u64 = 0 };

pub fn named(p: []const u8) Named {
    if (p.len == 0 or p[0] != 0) return .{ .path = p };
    const j = std.mem.indexOfScalarPos(u8, p, 1, 0) orelse return .{ .path = p };
    if (p[1] == 'a') return .{ .path = p[j + 1 ..], .op = .add };
    return .{ .path = p[j + 1 ..], .op = .cut, .size = std.fmt.parseInt(u64, p[2..j], 10) catch 0 };
}

pub const Output = struct { path: []const u8, data: []const u8 };

const Step = struct {
    path: []const u8,
    target: []const u8,
    data: []const u8,
    st: ?Dir.Stat,
    in_place: bool = false,
    temp: ?[]const u8 = null,
    old: ?[]const u8 = null,
    backup: ?[]const u8 = null,
};
const Edit = struct { path: []const u8, op: @FieldType(Named, "op"), size: u64, data: []const u8 };
const Done = union(enum) {
    step: *Step,
    cut: struct { path: []const u8, tail: []const u8 },
    added: struct { path: []const u8, size: ?u64 },
};

/// Write files, in order, all of them or, if one can't be written, none:
/// null, or why not. Each is first written beside its target, under a
/// temporary name, which finds nearly everything that can go wrong (no such
/// directory, no permission, a full disk) while nothing has changed; then
/// each is renamed to its target. If a rename fails even so, those done are
/// undone. What this can't do: a crash between two renames leaves the first
/// files new and the others old (each file is whole), and so another process
/// may see them; and a pipe or a device is written as it is, last, and can't
/// be undone.
pub fn writeAll(a: Allocator, all: []const Output) !?[]const u8 {
    var w = Writing{ .a = a };
    defer for (w.temps.items) |t| remove(t); // (renamed, or never made)
    w.run(all) catch |e| {
        const reason = w.reason orelse why(e);
        var kept: std.ArrayList(u8) = .empty;
        std.mem.reverse(Done, w.done.items);
        for (w.done.items) |d| w.undo(d) catch {
            const path = switch (d) {
                .step => |s| s.path,
                .cut => |c| c.path,
                .added => |x| x.path,
            };
            try kept.appendSlice(a, if (kept.items.len > 0) ", " else "");
            try kept.appendSlice(a, path);
        };
        const text = try std.fmt.allocPrint(a, "cannot write {s}: {s}", .{ w.path, reason });
        return if (kept.items.len == 0) text else try std.fmt.allocPrint(a, "{s} (and couldn't put back {s})", .{ text, kept.items });
    };
    return null;
}

const Writing = struct {
    a: Allocator,
    path: []const u8 = "", // being worked on
    reason: ?[]const u8 = null,
    temps: std.ArrayList([]const u8) = .empty,
    done: std.ArrayList(Done) = .empty,

    fn temp(w: *Writing, target: []const u8) ![]const u8 {
        const name = try std.fmt.allocPrint(w.a, ".raisin-{d}-{x}-{d}.tmp", .{ std.c.getpid(), @as(u64, @bitCast(now())), w.temps.items.len });
        const t = try std.fs.path.join(w.a, &.{ std.fs.path.dirname(target) orelse ".", name });
        try w.temps.append(w.a, t);
        return t;
    }

    fn run(w: *Writing, all: []const Output) !void {
        const a = w.a;
        var steps: std.StringArrayHashMapUnmanaged(*Step) = .empty; // by target: the last write of a file is the one that counts
        var streams: std.ArrayList(Output) = .empty;
        var edits: std.ArrayList(Edit) = .empty;
        const cwd = Dir.cwd();
        for (all) |f| {
            const n = named(f.path);
            w.path = n.path;
            const st = stat(n.path);
            if (st) |s| if (s.kind == .directory) return error.IsDir;
            if (n.op != .whole) {
                try edits.append(a, .{ .path = n.path, .op = n.op, .size = n.size, .data = f.data });
                continue;
            }
            if (if (st) |s| s.kind != .file else if (cwd.statFile(io, n.path, .{ .follow_symlinks = false })) |_| true else |_| false) {
                try streams.append(a, .{ .path = n.path, .data = f.data }); // (a pipe, a device, a link to nothing yet)
                continue;
            }
            if (st != null) try cwd.access(io, n.path, .{ .write = true }); // (a rename would replace a read-only file)
            const target = if (st != null)
                try cwd.realPathFileAlloc(io, n.path, a)
            else
                try std.fs.path.join(a, &.{ try cwd.realPathFileAlloc(io, std.fs.path.dirname(n.path) orelse ".", a), std.fs.path.basename(n.path) });
            const s = try a.create(Step);
            s.* = .{ .path = n.path, .target = target, .data = f.data, .st = st };
            _ = steps.orderedRemove(target);
            try steps.put(a, target, s);
        }
        const backups = steps.count() + streams.items.len > 1; // (one rename needs no undoing)
        for (steps.values()) |s| {
            w.path = s.path;
            // (written in place, where a new file would lose something: its
            // other names, its owner)
            if (s.st) |st| s.in_place = st.nlink > 1 or !ours(a, s.target);
            if (!s.in_place) {
                const t = try w.temp(s.target);
                if (makeTemp(t, s)) |_| s.temp = t else |e| {
                    // (a file that may be written, in a directory that may not)
                    if (s.st == null or (e != error.AccessDenied and e != error.PermissionDenied)) return e;
                    s.in_place = true;
                }
            }
            if (s.in_place) {
                s.old = read(a, s.target) catch null; // (may be written, not read: can't be undone)
            } else if (s.st != null and backups) {
                const b = try w.temp(s.target);
                cwd.hardLink(s.target, cwd, b, io, .{}) catch
                    try cwd.copyFile(s.target, cwd, b, io, .{}); // (a file system without links)
                s.backup = b;
            }
        }
        // what is added to files, or cut off, first: it may still fail for want
        // of space, and is undone by cutting back, or adding back
        for (edits.items) |e| {
            w.path = e.path;
            const size: ?u64 = if (stat(e.path)) |st| st.size else null;
            if (e.op == .cut) {
                if ((size orelse 0) < e.size) {
                    w.reason = try std.fmt.allocPrint(a, "it has {d} bytes, fewer than the {d} that it had (it was cut short, or replaced)", .{ size orelse 0, e.size });
                    return error.Refused;
                }
                if (size == null or size.? == e.size) continue;
                const old = try read(a, e.path);
                try w.done.append(a, .{ .cut = .{ .path = e.path, .tail = old[e.size..] } });
                try cut(e.path, e.size);
            } else {
                try w.done.append(a, .{ .added = .{ .path = e.path, .size = size } });
                try add(e.path, e.data);
            }
        }
        // those that may still fail for want of space first
        for ([_]bool{ true, false }) |in_place| for (steps.values()) |s| {
            if (s.in_place != in_place) continue;
            w.path = s.path;
            if (in_place) try w.done.append(a, .{ .step = s }); // (a write that fails may have done a part)
            if (in_place) try write(s.target, s.data) else try rename(s.temp.?, s.target);
            if (!in_place) try w.done.append(a, .{ .step = s });
        };
        for (streams.items) |s| {
            w.path = s.path;
            try write(s.path, s.data);
        }
    }

    fn undo(_: *Writing, d: Done) !void {
        switch (d) {
            .cut => |c| try add(c.path, c.tail),
            .added => |x| if (x.size) |n| try cut(x.path, n) else try Dir.cwd().deleteFile(io, x.path),
            .step => |s| if (s.old) |old| {
                try write(s.target, old);
            } else if (s.backup) |b| {
                try rename(b, s.target);
            } else if (s.st == null) {
                try Dir.cwd().deleteFile(io, s.target);
            } else return error.Lost,
        }
    }
};

fn makeTemp(path: []const u8, s: *const Step) !void {
    try Dir.cwd().writeFile(io, .{ .sub_path = path, .data = s.data, .flags = .{ .exclusive = true } });
    if (s.st) |st| try Dir.cwd().setFilePermissions(io, path, st.permissions, .{});
}

/// Data at the end of a file, made if it isn't there.
pub fn add(path: []const u8, data: []const u8) !void {
    const f = try Dir.cwd().createFile(io, path, .{ .truncate = false });
    defer f.close(io);
    try f.writePositionalAll(io, data, try f.length(io));
}

pub fn cut(path: []const u8, size: u64) !void {
    const f = try Dir.cwd().openFile(io, path, .{ .mode = .read_write });
    defer f.close(io);
    try f.setLength(io, size);
}

// Is the file at path this user's?
fn ours(a: Allocator, path: []const u8) bool {
    const p = a.dupeSentinel(u8, path, 0) catch return true;
    if (builtin.os.tag == .linux) {
        const linux = std.os.linux;
        var x: linux.Statx = undefined;
        if (linux.errno(linux.statx(linux.AT.FDCWD, p, 0, .{ .UID = true }, &x)) != .SUCCESS) return true;
        return x.uid == linux.getuid();
    }
    var st: std.c.Stat = undefined;
    return std.c.stat(p, &st) != 0 or st.uid == std.c.getuid();
}

pub const Entry = struct { name: []const u8, kind: std.Io.File.Kind };

/// What is in directory path, by name.
pub fn list(a: Allocator, path: []const u8) ![]Entry {
    var dir = try std.Io.Dir.cwd().openDir(io, path, .{ .iterate = true });
    defer dir.close(io);
    var out: std.ArrayList(Entry) = .empty;
    var it = dir.iterate();
    while (try it.next(io)) |e| try out.append(a, .{ .name = try a.dupe(u8, e.name), .kind = e.kind });
    std.mem.sort(Entry, out.items, {}, struct {
        fn less(_: void, x: Entry, y: Entry) bool {
            return std.mem.lessThan(u8, x.name, y.name);
        }
    }.less);
    return out.items;
}

test "files that are written together" {
    io = std.testing.io;
    var arena: std.heap.ArenaAllocator = .init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var tmp = std.testing.tmpDir(.{ .iterate = true });
    defer tmp.cleanup();
    const T = struct {
        a: Allocator,
        dir: []const u8,
        fn at(t: @This(), name: []const u8) []const u8 {
            return std.fs.path.join(t.a, &.{ t.dir, name }) catch unreachable;
        }
        fn has(t: @This(), name: []const u8, want: []const u8) !void {
            try std.testing.expectEqualStrings(want, try read(t.a, t.at(name)));
        }
        fn has_files(t: @This(), n: usize) !void {
            try std.testing.expectEqual(n, (try list(t.a, t.dir)).len);
        }
    };
    const t = T{ .a = a, .dir = try tmp.dir.realPathFileAlloc(io, ".", a) };
    const ok = std.testing.expectEqual;
    const cwd = Dir.cwd();

    // new and old files; the last write of a file, under any name, counts
    try write(t.at("a"), "0");
    try cwd.setFilePermissions(io, t.at("a"), .fromMode(0o640), .{});
    try cwd.symLink(io, "a", t.at("link"), .{});
    try ok(null, try writeAll(a, &.{ .{ .path = t.at("a"), .data = "1" }, .{ .path = t.at("b"), .data = "1" }, .{ .path = t.at("link"), .data = "2" } }));
    try t.has("a", "2");
    try t.has("b", "1");
    try ok(0o640, stat(t.at("a")).?.permissions.toMode() & 0o777);
    try ok(.sym_link, (try cwd.statFile(io, t.at("link"), .{ .follow_symlinks = false })).kind);

    // a directory in the way: nothing is changed, no temporary file left
    try cwd.createDir(io, t.at("d"), .default_dir);
    const why_not = (try writeAll(a, &.{ .{ .path = t.at("a"), .data = "3" }, .{ .path = t.at("new"), .data = "3" }, .{ .path = t.at("d"), .data = "3" } })).?;
    try std.testing.expect(std.mem.indexOf(u8, why_not, "/d: EISDIR") != null);
    try t.has("a", "2");
    try t.has_files(4);

    // a file with another name is written in place, and keeps it
    try cwd.hardLink(t.at("b"), cwd, t.at("b2"), io, .{});
    try ok(null, try writeAll(a, &.{.{ .path = t.at("b"), .data = "4" }}));
    try t.has("b2", "4");

    // a failure once some are written (the last is on a full disk): they are undone
    const full = (try writeAll(a, &.{ .{ .path = t.at("b"), .data = "5" }, .{ .path = t.at("a"), .data = "5" }, .{ .path = t.at("new"), .data = "5" }, .{ .path = "/dev/full", .data = "5" } })).?;
    try std.testing.expect(std.mem.startsWith(u8, full, "cannot write /dev/full: ENOSPC"));
    try t.has("a", "2");
    try t.has("b", "4");
    try t.has("b2", "4");
    try t.has_files(5);
}

/// A file as it was when it was read: null if it wasn't there.
pub const Stamp = struct {
    path: []const u8,
    ms: ?f64 = null,
    size: ?u64 = null,

    pub fn of(path: []const u8) Stamp {
        const st = stat(path) orelse return .{ .path = path };
        const ns = st.mtime.nanoseconds;
        const sec: f64 = @floatFromInt(@divFloor(ns, 1_000_000_000));
        const rest: f64 = @floatFromInt(@mod(ns, 1_000_000_000));
        return .{ .path = path, .ms = sec * 1000 + rest / 1_000_000, .size = st.size };
    }

    pub fn same(s: Stamp, v: std.json.Value) bool {
        if (v != .array or v.array.items.len != 3) return false;
        const x = v.array.items;
        if (x[0] != .string or !std.mem.eql(u8, x[0].string, s.path)) return false;
        const ms: ?f64 = switch (x[1]) {
            .float => |f| f,
            .integer => |i| @floatFromInt(i),
            else => null,
        };
        const size: ?u64 = if (x[2] == .integer) @intCast(x[2].integer) else null;
        return std.meta.eql(ms, s.ms) and std.meta.eql(size, s.size);
    }

    pub fn jsonStringify(s: Stamp, w: *std.json.Stringify) !void {
        try w.beginArray();
        try w.write(s.path);
        try w.write(s.ms);
        try w.write(s.size);
        try w.endArray();
    }
};
