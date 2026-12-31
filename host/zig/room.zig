//! The room on the disk where a server's journal is, looked at every ten
//! seconds (EXTENSIONS.md, "A disk that is nearly full"): when it is nearly
//! full, events are refused before the program gets them, so that none fails
//! halfway, until there is room again. As host/zig/room.zig, for a server alone.
//!
//!     low         full within three days at the rate of the week's fastest day, or under 10% of all
//!     nearly full under 20 minutes of the fastest growth, or 200 MB
//!
//! The growth is that of the journal and the files beside it, as far as this
//! run has seen it. For tests, RAISIN_ROOM=FILE has what is free
//! ({"disk": BYTES, "disk_total": BYTES}), and RAISIN_ROOM_EVERY how often it looks (100ms, 2s).
const std = @import("std");
const files = @import("files.zig");

const gpa = std.heap.c_allocator;
pub const FULL = 200 << 20; // bytes
const WEEK = 7 * 24 * 60; // minutes

pub const Level = enum(u8) { ok, low, critical };

pub const Room = struct {
    dir: []const u8,
    name: []const u8, // the journal's, in dir: its files are those whose names begin so
    level: std.atomic.Value(Level) = .init(.ok),
    mins: []i64, // in each minute, the most that the files took; a ring
    minutes: usize = 0, // how many there were
    minute: i64 = 0, // the last one's

    pub fn init(journal: []const u8) !*Room {
        const r = try gpa.create(Room);
        r.* = .{ .dir = std.fs.path.dirname(journal) orelse ".", .name = std.fs.path.basename(journal), .mins = try gpa.alloc(i64, WEEK) };
        return r;
    }

    /// Are events to be refused?
    pub fn full(r: *const Room) bool {
        return r.level.load(.acquire) == .critical;
    }

    pub fn watch(r: *Room, comptime say: fn (comptime []const u8, anytype) void) void {
        while (true) {
            r.look(say);
            std.Io.sleep(files.io, .fromMilliseconds(every()), .awake) catch {};
        }
    }

    fn every() i64 {
        const x = files.env("RAISIN_ROOM_EVERY") orelse return 10_000;
        const ms = std.mem.endsWith(u8, x, "ms");
        const n = std.fmt.parseInt(i64, std.mem.trimEnd(u8, x, "ms"), 10) catch return 10_000;
        return std.math.clamp(if (ms) n else n *| 1000, 1, 1 << 32);
    }

    pub fn look(r: *Room, comptime say: fn (comptime []const u8, anytype) void) void {
        var arena: std.heap.ArenaAllocator = .init(gpa);
        defer arena.deinit();
        const a = arena.allocator();
        const now = @divFloor(files.now(), 60 * std.time.ns_per_s);
        const took = usedIn(a, r.dir, r.name);
        if (r.minutes == 0 or now != r.minute) {
            r.mins[r.minutes % WEEK] = took;
            r.minutes += 1;
            r.minute = now;
        } else {
            const last = &r.mins[(r.minutes - 1) % WEEK];
            last.* = @max(last.*, took);
        }
        const disk = space(a, r.dir) orelse return;
        const is: Level = if (disk.free < FULL or disk.free < r.rise(20)) .critical else if (disk.free < @max(@divTrunc(disk.all, 10), 3 * r.rise(24 * 60))) .low else .ok;
        const was = r.level.swap(is, .acq_rel);
        if (is == was) return;
        const left = amount(a, disk.free) catch return;
        if (is == .critical) say("the disk is nearly full ({s} free): events are refused until there is room again", .{left}) //
        else if (was == .critical) say("there is room on the disk again ({s} free): events are taken", .{left}) //
        else if (is == .ok) say("there is enough disk again ({s} free)", .{left}) //
        else say("the disk is low: {s} free", .{left});
    }

    // The most that the files grew by within span minutes. (Each minute, against the least of
    // those before it in the span.)
    fn rise(r: *const Room, span: usize) i64 {
        const n = @min(r.minutes, WEEK);
        const queue = gpa.alloc(usize, n) catch return 0; // of what may be the least yet: rising
        defer gpa.free(queue);
        var from: usize = 0;
        var to: usize = 0;
        var most: i64 = 0;
        for (r.minutes - n..r.minutes) |i| {
            const v = r.mins[i % WEEK];
            while (from < to and queue[from] + span < i) from += 1;
            if (from < to) most = @max(most, v - r.mins[queue[from] % WEEK]);
            while (from < to and r.mins[queue[to - 1] % WEEK] >= v) to -= 1;
            queue[to] = i;
            to += 1;
        }
        return most;
    }

};

/// How many bytes a journal and the files beside it take.
pub fn used(a: std.mem.Allocator, journal: []const u8) i64 {
    return usedIn(a, std.fs.path.dirname(journal) orelse ".", std.fs.path.basename(journal));
}

fn usedIn(a: std.mem.Allocator, path: []const u8, name: []const u8) i64 {
    var n: u64 = 0;
    var dir = std.Io.Dir.cwd().openDir(files.io, path, .{ .iterate = true }) catch return 0;
    defer dir.close(files.io);
    var it = dir.iterate();
    while (it.next(files.io) catch null) |e| {
        if (!std.mem.startsWith(u8, e.name, name) or e.name.len > name.len and e.name[name.len] != '.') continue;
        if (e.kind != .directory) {
            n += (dir.statFile(files.io, e.name, .{}) catch continue).size;
            continue;
        }
        var within = dir.openDir(files.io, e.name, .{ .iterate = true }) catch continue;
        defer within.close(files.io);
        var all = within.walk(a) catch continue;
        defer all.deinit();
        while (all.next(files.io) catch null) |x| {
            if (x.kind == .file) n += (x.dir.statFile(files.io, x.basename, .{}) catch continue).size;
        }
    }
    return @intCast(n);
}

const Space = struct { free: i64, all: i64 };

/// What the disk where a directory is has, in bytes.
pub fn space(a: std.mem.Allocator, dir: []const u8) ?Space {
    var x = onDisk(a, dir);
    if (files.env("RAISIN_ROOM")) |file| {
        const said = std.json.parseFromSliceLeaky(struct { disk: ?i64 = null, disk_total: ?i64 = null }, a, files.read(a, file) catch return x, .{ .ignore_unknown_fields = true }) catch return x;
        if (x == null) x = .{ .free = 0, .all = 0 };
        if (said.disk) |n| x.?.free = n;
        if (said.disk_total) |n| x.?.all = n;
    }
    return x;
}

// (Linux's, on 64 bits; elsewhere it isn't known)
const StatFs = extern struct { type: i64, bsize: i64, blocks: u64, bfree: u64, bavail: u64, files: u64, ffree: u64, fsid: [2]i32, namelen: i64, frsize: i64, flags: i64, spare: [4]i64 };
extern "c" fn statfs(path: [*:0]const u8, to: *StatFs) c_int;

fn onDisk(a: std.mem.Allocator, dir: []const u8) ?Space {
    if (@import("builtin").os.tag != .linux) return null;
    var x: StatFs = undefined;
    if (statfs(a.dupeSentinel(u8, dir, 0) catch return null, &x) != 0) return null;
    return .{ .free = @as(i64, @intCast(x.bavail)) *| x.bsize, .all = @as(i64, @intCast(x.blocks)) *| x.bsize };
}

fn amount(a: std.mem.Allocator, n: i64) ![]const u8 {
    if (n >= 10 << 30) return std.fmt.allocPrint(a, "{d} GB", .{n >> 30});
    if (n >= 1 << 30) return std.fmt.allocPrint(a, "{d:.1} GB", .{@as(f64, @floatFromInt(n)) / (1 << 30)});
    return std.fmt.allocPrint(a, "{d} MB", .{n >> 20});
}

test "the most that it grew by" {
    var mins : [WEEK]i64 = @splat(0);
    var r = Room{ .dir = "", .name = "", .mins = &mins };
    for ([_]i64{ 5, 9, 2, 4, 3, 12, 12, 1 }) |v| {
        r.mins[r.minutes] = v;
        r.minutes += 1;
    }
    try std.testing.expectEqual(9, r.rise(1));
    try std.testing.expectEqual(10, r.rise(3));
    try std.testing.expectEqual(10, r.rise(7));
}
