//! What a native program says of itself ("raisin build", native.zig), at the end of
//! its file, for its releases (journal/recording.ray): JSON, its length and MARK. So
//! another program, which goes on from its state, needn't run it to know what it defines.
//! A server's has the files that it is served from before that (site.zig).
const std = @import("std");
const files = @import("files.zig");
const Site = @import("site.zig").Site;

const Allocator = std.mem.Allocator;
const MARK = "\x00raisin's program";

pub const About = struct {
    file: []const u8, // that it was built from
    definitions: []const u8 = "", // typecheck/main.ray's --definitions
    recursion: bool = false, // --recursion was given
    site: ?Site = null, // a server's

    /// Adds it to the end of the file at path.
    pub fn write(x: About, a: Allocator, path: []const u8) !void {
        try files.add(path, try x.bytes(a));
    }

    /// What is written, which of reads.
    pub fn bytes(x: About, a: Allocator) ![]const u8 {
        var out: std.ArrayList(u8) = .empty;
        var said = x;
        if (said.site) |*site| {
            site.files = try a.dupe(@import("site.zig").File, site.files);
            for (site.files) |*f| {
                try out.appendSlice(a, f.data);
                f.data = "";
            }
        }
        const from = out.items.len;
        try out.print(a, "{f}", .{std.json.fmt(said, .{})});
        const n = out.items.len - from;
        try out.appendSlice(a, &std.mem.toBytes(std.mem.nativeToLittle(u64, n)));
        try out.appendSlice(a, MARK);
        return out.items;
    }
};

/// Is that a program for the system itself?
pub fn isNative(bytes: []const u8) bool {
    return std.mem.startsWith(u8, bytes, "\x7fELF");
}

/// null: it isn't one that "raisin build" made (or an older one did). bytes: its end is enough.
pub fn of(a: Allocator, bytes: []const u8) !?About {
    if (!std.mem.endsWith(u8, bytes, MARK) or bytes.len < MARK.len + 8) return null;
    const end = bytes.len - MARK.len - 8;
    const n = std.mem.readInt(u64, bytes[end..][0..8], .little);
    if (n > end) return null;
    var x = try std.json.parseFromSliceLeaky(About, a, bytes[end - n .. end], .{ .ignore_unknown_fields = true });
    if (x.site) |*site| {
        var at = end - n;
        for (site.files) |y| at = std.math.sub(u64, at, y.size) catch return null;
        for (site.files) |*y| {
            y.data = bytes[at..][0..y.size];
            at += y.size;
        }
    }
    return x;
}

/// This program's own; null: as of's.
pub fn ofSelf(a: Allocator) !?About {
    return of(a, try endOfSelf(a) orelse return null);
}

/// What write added to this program's file; null: nothing did.
pub fn endOfSelf(a: Allocator) !?[]const u8 {
    const size = (files.stat("/proc/self/exe") orelse return null).size;
    const f = try std.Io.Dir.cwd().openFile(files.io, "/proc/self/exe", .{});
    defer f.close(files.io);
    var n: u64 = 8 + MARK.len;
    // (first the numbers at the end say how long the text before them is, then that says how long the files are)
    for (0..3) |k| {
        if (n > size) return null;
        const got = try a.alloc(u8, n);
        if (try f.readPositionalAll(files.io, got, size - n) != n or !std.mem.endsWith(u8, got, MARK)) return null;
        switch (k) {
            0 => n += std.mem.readInt(u64, got[0..8], .little),
            1 => {
                const x = try std.json.parseFromSliceLeaky(About, a, got[0 .. n - 8 - MARK.len], .{ .ignore_unknown_fields = true });
                if (x.site) |site| for (site.files) |y| {
                    n += y.size;
                };
            },
            else => return got,
        }
    }
    unreachable;
}

const linux = std.os.linux;

/// Where that program can be started from, by this process and those it starts, as long as it runs.
/// (A release's file needn't be executable, or on a disk that allows it.)
pub fn startable(a: Allocator, bytes: []const u8) !struct { []const u8, std.c.fd_t } {
    if (@import("builtin").os.tag != .linux) return error.Unsupported;
    const r = linux.memfd_create("raisin", 0);
    if (linux.errno(r) != .SUCCESS) return error.SystemResources;
    const fd: std.c.fd_t = @intCast(r);
    errdefer _ = std.c.close(fd);
    var rest = bytes;
    while (rest.len > 0) {
        const n = std.c.write(fd, rest.ptr, rest.len);
        if (n <= 0) return error.SystemResources;
        rest = rest[@intCast(n)..];
    }
    return .{ try std.fmt.allocPrint(a, "/proc/self/fd/{d}", .{fd}), fd };
}

/// Goes on as that program, with args; only returns if it can't.
pub fn become(a: Allocator, bytes: []const u8, args: []const []const u8) !noreturn {
    const from, const fd = try startable(a, bytes);
    _ = std.c.fcntl(fd, std.c.F.SETFD, @as(c_int, std.c.FD_CLOEXEC)); // (it isn't kept twice, if it does the same)
    const path = try a.dupeSentinel(u8, from, 0);
    const argv = try a.allocSentinel(?[*:0]const u8, args.len, null);
    for (argv, args) |*to, x| to.* = try a.dupeSentinel(u8, x, 0);
    _ = std.c.execve(path, argv, @ptrCast(std.c.environ));
    return error.InvalidExe;
}
