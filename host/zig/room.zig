//! How much disk and memory a server has left, looked at every ten seconds (EXTENSIONS.md, "A disk that
//! is nearly full" and "Moving work by itself").
//!
//!               low                                                  critical
//!     disk      full within three days at the rate of the week's     under 20 minutes of the fastest growth, or 200 MB
//!               fastest day, or under 10% of all
//!     memory    under twice the most that went within 10 minutes,    under 5% of all
//!               or 15% of all
//!
//! When the disk is nearly full, events are refused before the program gets them, so that none fails
//! halfway, until there is room again. One of several servers moves work away when something is low,
//! and hands over all if the disk is critical (balance.zig).
//!
//! The disk's growth is that of the journal and the files beside it. Both go by what this run has seen, in
//! the last week. For tests, RAISIN_ROOM=FILE has what is free
//! ({"disk": BYTES, "disk_total": BYTES, "memory": BYTES, "memory_total": BYTES}), and RAISIN_ROOM_EVERY how often it looks (100ms, 2s).
const std = @import("std");
const files = @import("files.zig");

const gpa = std.heap.c_allocator;
pub const FULL = 200 << 20; // bytes
const WEEK = 7 * 24 * 60; // minutes
const ARRIVING = 10; // minutes: what a program takes in them once it is started isn't growth

pub const Level = enum(u8) { ok, low, critical };

/// What the other servers are told, in MB (load/balance.ray's). disk: -1: not known.
pub const Said = struct { disk: i64, disk_low: i64, disk_is: u8, memory: i64, memory_low: i64, memory_is: u8 };

/// Whose room it is: a server's of its own; that of the one in front of groups, which says what is low; or that of a group.
pub const Of = enum { alone, front, group };

// An amount without its changes while something is on its way.
const Steady = struct {
    last: ?i64 = null,
    off: i64 = 0,

    fn next(x: *Steady, v: i64, arrives_: bool) i64 {
        if (arrives_) if (x.last) |l| {
            x.off = l - v;
        };
        x.last = v + x.off;
        return v + x.off;
    }
};

pub const Room = struct {
    dir: []const u8,
    name: []const u8, // the journal's, in dir: its files are those whose names begin so
    of: Of = .alone,
    level: std.atomic.Value(Level) = .init(.ok), // the disk's
    memory: std.atomic.Value(Level) = .init(.ok),
    arrived: std.atomic.Value(i64) = .init(0), // the minute when something was started here last
    free: std.atomic.Value(i64) = .init(-1), // bytes, of the disk
    disk_low: std.atomic.Value(i64) = .init(0),
    memory_free: std.atomic.Value(i64) = .init(-1),
    memory_low: std.atomic.Value(i64) = .init(0),
    // in each minute, the most that the files took, and that was gone of the memory (what was free, as a number below 0); rings
    mins: []i64,
    memory_mins: []i64,
    took_was: Steady = .{},
    gone_was: Steady = .{},
    minutes: usize = 0, // how many there were
    minute: i64 = 0, // the last one's

    pub fn init(journal: []const u8, of: Of) !*Room {
        const r = try gpa.create(Room);
        r.* = .{ .dir = std.fs.path.dirname(journal) orelse ".", .name = std.fs.path.basename(journal), .of = of, .mins = try gpa.alloc(i64, WEEK), .memory_mins = try gpa.alloc(i64, WEEK) };
        r.arrives();
        return r;
    }

    /// Are events to be refused?
    pub fn full(r: *const Room) bool {
        return r.level.load(.acquire) == .critical;
    }

    /// A program is started here, or a copy of one's journal comes.
    pub fn arrives(r: *Room) void {
        r.arrived.store(@divFloor(files.now(), 60 * std.time.ns_per_s), .release);
    }

    pub fn said(r: *const Room) Said {
        const free = r.free.load(.acquire);
        const memory = r.memory_free.load(.acquire);
        return .{ .disk = if (free < 0) -1 else free >> 20, .disk_low = r.disk_low.load(.acquire) >> 20, .disk_is = @backingInt(r.level.load(.acquire)), .memory = if (memory < 0) -1 else memory >> 20, .memory_low = r.memory_low.load(.acquire) >> 20, .memory_is = @backingInt(r.memory.load(.acquire)) };
    }

    pub fn watch(r: *Room, comptime say: fn (comptime []const u8, anytype) void) void {
        while (true) {
            r.look(say);
            r.rest();
        }
    }

    /// Until it is to look again.
    pub fn rest(_: *const Room) void {
        std.Io.sleep(files.io, .fromMilliseconds(every()), .awake) catch {};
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
        const arriving = now - r.arrived.load(.acquire) < ARRIVING;
        const memory = memoryOf(a);
        const took = r.took_was.next(usedIn(a, r.dir, r.name), arriving);
        const gone = r.gone_was.next(-memory.free, arriving);
        if (r.minutes == 0 or now != r.minute) {
            r.mins[r.minutes % WEEK] = took;
            r.memory_mins[r.minutes % WEEK] = gone;
            r.minutes += 1;
            r.minute = now;
        } else for ([_][]i64{ r.mins, r.memory_mins }, [_]i64{ took, gone }) |mins, v| {
            const last = &mins[(r.minutes - 1) % WEEK];
            last.* = @max(last.*, v);
        }
        if (r.of != .group and memory.all > 0) {
            const low = @max(@divTrunc(memory.all * 15, 100), 2 * r.rise(r.memory_mins, 10));
            r.memory_free.store(memory.free, .release);
            r.memory_low.store(low, .release);
            r.changes(a, "memory", &r.memory, if (memory.free < @divTrunc(memory.all, 20)) .critical else if (memory.free < low) .low else .ok, memory.free, say);
        }
        const disk = space(a, r.dir) orelse return;
        const low = @max(@divTrunc(disk.all, 10), 3 * r.rise(r.mins, 24 * 60));
        r.free.store(disk.free, .release);
        r.disk_low.store(low, .release);
        r.changes(a, "disk", &r.level, if (disk.free < FULL or disk.free < r.rise(r.mins, 20)) .critical else if (disk.free < low) .low else .ok, disk.free, say);
    }

    fn changes(r: *const Room, a: std.mem.Allocator, comptime what: []const u8, of: *std.atomic.Value(Level), is: Level, free: i64, comptime say: fn (comptime []const u8, anytype) void) void {
        const was = of.swap(is, .acq_rel);
        if (is == was) return;
        const left = amount(a, free) catch return;
        const disk = comptime std.mem.eql(u8, what, "disk");
        if (disk and r.of != .front) {
            if (is == .critical) return say("the disk is nearly full ({s} free): events are refused until there is room again", .{left});
            if (was == .critical) return say("there is room on the disk again ({s} free): events are taken", .{left});
        }
        // (the one in front says what is low; and what it does when the disk is full)
        if (r.of == .group or disk and is == .critical) return;
        if (is == .ok) say("there is enough {s} again ({s} free)", .{ what, left }) else say("the {s} is {s}: {s} free", .{ what, @tagName(is), left });
    }

    // The most that an amount rose by within span minutes. (Each minute, against the least of
    // those before it in the span.)
    fn rise(r: *const Room, mins: []const i64, span: usize) i64 {
        const n = @min(r.minutes, WEEK);
        const queue = gpa.alloc(usize, n) catch return 0; // of what may be the least yet: rising
        defer gpa.free(queue);
        var from: usize = 0;
        var to: usize = 0;
        var most: i64 = 0;
        for (r.minutes - n..r.minutes) |i| {
            const v = mins[i % WEEK];
            while (from < to and queue[from] + span < i) from += 1;
            if (from < to) most = @max(most, v - mins[queue[from] % WEEK]);
            while (from < to and mins[queue[to - 1] % WEEK] >= v) to -= 1;
            queue[to] = i;
            to += 1;
        }
        return most;
    }
};

/// Why a server that is one of several isn't started, or null: its disk is nearly full, and the others go on.
pub fn fullAt(a: std.mem.Allocator, journal: []const u8) !?[]const u8 {
    const disk = space(a, std.fs.path.dirname(journal) orelse ".") orelse return null;
    if (disk.free >= FULL) return null;
    return try std.fmt.allocPrint(a, "the disk is nearly full ({s} free): make room, then start it again", .{try amount(a, disk.free)});
}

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

/// What the memory has left, in bytes. (all: 0: not known.)
fn memoryOf(a: std.mem.Allocator) Space {
    const is = @import("load.zig").memory(a);
    var x = Space{ .free = @intCast(is.free << 20), .all = @intCast(is.all << 20) };
    if (files.env("RAISIN_ROOM")) |file| {
        const said = std.json.parseFromSliceLeaky(struct { memory: ?i64 = null, memory_total: ?i64 = null }, a, files.read(a, file) catch return x, .{ .ignore_unknown_fields = true }) catch return x;
        if (said.memory) |n| x.free = n;
        if (said.memory_total) |n| x.all = n;
    }
    return x;
}

pub fn amount(a: std.mem.Allocator, n: i64) ![]const u8 {
    if (n >= 10 << 30) return std.fmt.allocPrint(a, "{d} GB", .{n >> 30});
    if (n >= 1 << 30) return std.fmt.allocPrint(a, "{d:.1} GB", .{@as(f64, @floatFromInt(n)) / (1 << 30)});
    return std.fmt.allocPrint(a, "{d} MB", .{n >> 20});
}

test "the most that it grew by" {
    var mins : [WEEK]i64 = @splat(0);
    var r = Room{ .dir = "", .name = "", .mins = &mins, .memory_mins = &mins };
    for ([_]i64{ 5, 9, 2, 4, 3, 12, 12, 1 }) |v| {
        mins[r.minutes] = v;
        r.minutes += 1;
    }
    try std.testing.expectEqual(9, r.rise(&mins, 1));
    try std.testing.expectEqual(10, r.rise(&mins, 3));
    try std.testing.expectEqual(10, r.rise(&mins, 7));
}
