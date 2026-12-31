//! How a server does, minute by minute (raisin serve --load; EXTENSIONS.md, "How
//! busy a server is"; design/balance.md, "Measuring").
//!
//! The process that runs a group's program counts what it does (Meter), and tells the server in front
//! of it once a minute, on a line of its standard error; without groups that is the same process. The server
//! adds what it sees itself: how long clients waited, which values of the keys they named, and what
//! the machine has left. All that goes into its ledger: the last hour's in JOURNAL.load.now, written each
//! minute, and the hours before in JOURNAL.load, a line of JSON for each group and hour, for nine
//! days. None of it is part of the state, and no event waits for it.
//!
//! Several lines may be about the same hour and group (of a server that was started again, or of
//! several servers): they are added up when they are read, by load/report.ray.
const std = @import("std");
const files = @import("files.zig");
const rooms = @import("room.zig");
const engine = @import("engine_v8.zig");
const Raisin = @import("system.zig").Raisin;

const Allocator = std.mem.Allocator;
const gpa = std.heap.c_allocator;
const eql = std.mem.eql;
const Atomic = std.atomic.Value(i64);

const WAIT_STEPS = 40; // how many lengths of a client's wait are told apart, from 0.1 ms to 100 s (load/report.ray)
const BUSIEST = 32; // how many values of a key are counted
const KEPT = 9 * 24 * 3600; // s: a week, and the days that a change is compared with
const LONG = 80; // a longer value is counted by its beginning
const MS = std.time.ns_per_ms;

// ---- in the process that runs the program

pub const Told = struct { events: i64 = 0, busy: i64 = 0, related: i64 = 0, reads: i64 = 0 }; // (all but events in ms)

/// The beginning of the line that says it.
pub const TELLS = "raisin: %load ";

/// What the program did since it was asked last. The times are in ns.
pub const Meter = struct {
    events: Atomic = .init(0),
    busy: Atomic = .init(0),
    related: Atomic = .init(0),
    reads: Atomic = .init(0),

    /// What a call for so many events took, of which that part named only the --related-by field.
    pub fn did(m: *Meter, events: usize, related: usize, ns: i64) void {
        _ = m.events.fetchAdd(@intCast(events), .monotonic);
        _ = m.busy.fetchAdd(ns, .monotonic);
        if (related > 0) _ = m.related.fetchAdd(@divFloor(ns * @as(i64, @intCast(related)), @as(i64, @intCast(events))), .monotonic);
    }

    pub fn read(m: *Meter, ns: i64) void {
        _ = m.reads.fetchAdd(ns, .monotonic);
    }

    fn take(m: *Meter) Told {
        return .{ .events = m.events.swap(0, .monotonic), .busy = ms(&m.busy), .related = ms(&m.related), .reads = ms(&m.reads) };
    }

    // (what is less than one goes to the next)
    fn ms(n: *Atomic) i64 {
        const v = @divFloor(n.load(.monotonic), MS);
        _ = n.fetchSub(v * MS, .monotonic);
        return v;
    }

    /// (a thread) Says it each minute.
    pub fn tells(m: *Meter) void {
        while (true) {
            const at = @mod(files.now(), 60 * std.time.ns_per_s);
            sleep(@mod(58 * std.time.ns_per_s - at, 60 * std.time.ns_per_s) + 100 * MS);
            m.say();
        }
    }

    pub fn say(m: *Meter) void {
        const x = m.take();
        if (!std.meta.eql(x, Told{})) std.debug.print("{s}{f}\n", .{ TELLS, std.json.fmt(x, .{}) });
    }
};

fn sleep(ns: i64) void {
    std.Io.sleep(files.io, .fromNanoseconds(@max(ns, 0)), .awake) catch {};
}

// ---- in the server

pub const Count = struct { v: []const u8, n: i64, b: i64 = 0 }; // about how many events a value had, and in its busiest minute

/// An hour of a group at a server, or (group 0) of the server. Those that are lists of numbers have one for each minute.
pub const Line = struct {
    t: i64 = 0, // the hour's beginning, in seconds since 1970
    group: u32 = 0,
    role: []const u8 = "", // what it is here: "leads" or "backs"; or "asked": of its clients' requests
    events: []const i64 = &.{},
    busy: []const i64 = &.{}, // ms in which the program worked on events
    related: []const i64 = &.{}, // ... for those that named only the --related-by field
    reads: []const i64 = &.{}, // ... for pages
    longest: []const i64 = &.{}, // ms that a client waited
    waits: []const i64 = &.{}, // how many clients waited so long, by step
    keys: []const Count = &.{}, // the busiest values of the independent keys
    data: []const Count = &.{}, // ... of the related one
    of: i64 = 0, // how many requests named an independent key
    of_data: i64 = 0, // ... the related one
    memory: i64 = 0, // MB: the most of its processes in the hour
    disk: i64 = 0, // MB: its journal, and the files beside it
    // of a server:
    cores: i64 = 0,
    own: []const i64 = &.{}, // thousandths of a core that its processes took
    other: []const i64 = &.{}, // ... that everything else on the machine took
    free: []const i64 = &.{}, // MB of memory
    memory_all: i64 = 0,
    disk_free: i64 = 0, // MB, the least in the hour
    disk_all: i64 = 0,

    // What isn't there is left out.
    fn write(l: *const Line, a: Allocator, out: *std.ArrayList(u8)) !void {
        try out.print(a, "{{\"t\":{d}", .{l.t});
        inline for (@typeInfo(Line).@"struct".field_names[1..]) |name| {
            const v = @field(l, name);
            const none = switch (@typeInfo(@TypeOf(v))) {
                .int => v == 0,
                else => v.len == 0,
            };
            if (!none) try out.print(a, ",\"{s}\":{f}", .{ name, std.json.fmt(v, .{}) });
        }
        try out.appendSlice(a, "}\n");
    }
};

// By minute of the hour, as far as there is one.
const Minutes = struct {
    v: [60]i64 = @splat(0),
    n: usize = 0,

    fn at(m: *Minutes, i: usize) *i64 {
        m.n = @max(m.n, i + 1);
        return &m.v[i];
    }
    fn all(m: *const Minutes) []const i64 {
        return m.v[0..m.n];
    }
};

const Part = struct {
    group: u32,
    role: []const u8,
    events: Minutes = .{},
    busy: Minutes = .{},
    related: Minutes = .{},
    reads: Minutes = .{},
    longest: Minutes = .{},
    waits: [WAIT_STEPS + 1]i64 = @splat(0),
    waited: bool = false,
    memory: i64 = 0,
    disk: i64 = 0,
    own: Minutes = .{},
    other: Minutes = .{},
    free: Minutes = .{},
    memory_all: i64 = 0,
    disk_free: i64 = 0,
    disk_all: i64 = 0,
    keys: Busiest = .{},
    data: Busiest = .{},
};

// Counts the busiest of any number of values: the one that has the fewest gives its place, and its
// count, to a new one (so a count may be too high, by at most that).
const Busiest = struct {
    const Of = struct { n: i64, before: i64 = 0, burst: i64 = 0 }; // before: n at the minute's beginning
    at: std.StringArrayHashMapUnmanaged(Of) = .empty,
    total: i64 = 0,

    fn add(s: *Busiest, given: []const u8) !void {
        var b: [LONG + 4]u8 = undefined;
        var v = given;
        if (v.len > LONG) {
            var n: usize = LONG;
            while (n > 0 and v[n] & 0xc0 == 0x80) n -= 1;
            v = std.fmt.bufPrint(&b, "{s}...", .{v[0..n]}) catch unreachable;
        }
        s.total += 1;
        if (s.at.getPtr(v)) |x| {
            x.n += 1;
            return;
        }
        var is = Of{ .n = 1 };
        if (s.at.count() >= BUSIEST) {
            var least: usize = 0;
            for (s.at.values(), 0..) |x, i| if (x.n < s.at.values()[least].n) {
                least = i;
            };
            const n = s.at.values()[least].n;
            const old = s.at.keys()[least];
            s.at.swapRemoveAt(least);
            gpa.free(old);
            is = .{ .n = n + 1, .before = n };
        }
        try s.at.put(gpa, try gpa.dupe(u8, v), is);
    }

    fn minute(s: *Busiest) void {
        for (s.at.values()) |*x| {
            x.burst = @max(x.burst, x.n - x.before);
            x.before = x.n;
        }
    }

    fn counts(s: *const Busiest, a: Allocator) ![]const Count {
        const out = try a.alloc(Count, s.at.count());
        for (out, s.at.keys(), s.at.values()) |*to, v, x| to.* = .{ .v = v, .n = x.n, .b = @max(x.burst, x.n - x.before) };
        std.mem.sort(Count, out, {}, struct {
            fn less(_: void, x: Count, y: Count) bool {
                return x.n > y.n or x.n == y.n and std.mem.lessThan(u8, x.v, y.v);
            }
        }.less);
        return out;
    }

    fn deinit(s: *Busiest) void {
        for (s.at.keys()) |v| gpa.free(v);
        s.at.deinit(gpa);
    }
};

/// A group that runs here.
pub const Here = struct { number: u32, leads: bool, pid: std.c.pid_t, journal: []const u8 };

pub const Ledger = struct {
    path: []const u8, // JOURNAL.load
    dir: []const u8,
    /// What runs here now.
    groups: *const fn (*anyopaque, Allocator) anyerror![]const Here,
    owner: *anyopaque,
    own: ?*Meter = null, // of the program that this process runs itself, as group 1
    cores: i64,
    mutex: std.Io.Mutex = .init,
    hour: i64 = 0, // that the rest is of, since 1970
    parts: std.ArrayList(*Part) = .empty,
    ticks: ?std.AutoHashMapUnmanaged(std.c.pid_t, i64) = null, // of each process, when it was looked at last
    busy: i64 = 0, // ... of the machine
    over: bool = false,

    /// Goes on with what is noted beside the journal.
    pub fn start(journal: []const u8, owner: *anyopaque, groups: *const fn (*anyopaque, Allocator) anyerror![]const Here, own: ?*Meter) !*Ledger {
        const l = try gpa.create(Ledger);
        l.* = .{ .path = try std.mem.concat(gpa, u8, &.{ journal, ".load" }), .dir = std.fs.path.dirname(journal) orelse ".", .owner = owner, .groups = groups, .own = own, .cores = coresHere() };
        var arena: std.heap.ArenaAllocator = .init(gpa);
        defer arena.deinit();
        const a = arena.allocator();
        const now = seconds();
        l.hour = @divFloor(now, 3600);
        const last = try l.beside(a);
        if (files.read(a, last)) |text| {
            files.add(l.path, text) catch {};
            files.remove(last);
        } else |_| {}
        l.forget(a, now) catch {};
        l.look(a, @divFloor(now, 60)) catch {};
        (try std.Thread.spawn(.{ .stack_size = 4 << 20 }, minutes, .{l})).detach();
        return l;
    }

    fn beside(l: *Ledger, a: Allocator) ![]const u8 {
        return std.mem.concat(a, u8, &.{ l.path, ".now" });
    }

    fn lock(l: *Ledger) void {
        l.mutex.lockUncancelable(files.io);
    }

    fn unlock(l: *Ledger) void {
        l.mutex.unlock(files.io);
    }

    fn minutes(l: *Ledger) void {
        while (true) {
            const next = @divFloor(seconds(), 60) + 1;
            sleep(next * 60 * std.time.ns_per_s - files.now());
            if (l.over) return;
            l.minute(next - 1, next) catch {};
        }
    }

    // (with the mutex)
    fn part(l: *Ledger, group: u32, role: []const u8) !*Part {
        for (l.parts.items) |p| if (p.group == group and eql(u8, p.role, role)) return p;
        const p = try gpa.create(Part);
        p.* = .{ .group = group, .role = role };
        try l.parts.append(gpa, p);
        return p;
    }

    /// A client waited so many ns for the answer to a request for that group.
    pub fn waited(l: *Ledger, group: u32, ns: i64) void {
        const i: usize = @intCast(@mod(@divFloor(seconds(), 60), 60));
        l.lock();
        defer l.unlock();
        const p = l.part(group, "asked") catch return;
        p.waited = true;
        p.waits[step(ns)] += 1;
        const at = p.longest.at(i);
        at.* = @max(at.*, @divFloor(ns, MS));
    }

    /// A request for that group named a value, of the related key or else of an independent one.
    pub fn named(l: *Ledger, group: u32, related: bool, v: []const u8) void {
        l.lock();
        defer l.unlock();
        const p = l.part(group, "asked") catch return;
        (if (related) &p.data else &p.keys).add(v) catch {};
    }

    /// The process that runs a group said that, on a line after TELLS.
    pub fn heard(l: *Ledger, group: u32, text: []const u8) void {
        var arena: std.heap.ArenaAllocator = .init(gpa);
        defer arena.deinit();
        const x = std.json.parseFromSliceLeaky(Told, arena.allocator(), text, .{ .ignore_unknown_fields = true }) catch return;
        const here = l.groups(l.owner, arena.allocator()) catch return;
        l.told(group, for (here) |h| {
            if (h.number == group) break h.leads;
        } else false, x, @divFloor(seconds(), 60)) catch {};
    }

    fn told(l: *Ledger, group: u32, leads: bool, x: Told, minute_: i64) !void {
        if (std.meta.eql(x, Told{})) return;
        const i: usize = @intCast(@mod(minute_, 60));
        l.lock();
        defer l.unlock();
        const p = try l.part(group, if (leads) "leads" else "backs");
        p.events.at(i).* += x.events;
        p.busy.at(i).* += x.busy;
        if (x.related > 0) p.related.at(i).* += x.related;
        if (x.reads > 0) p.reads.at(i).* += x.reads;
    }

    // One ends: the hour so far is written, and the hour if it is over. Both are counted since 1970.
    fn minute(l: *Ledger, of: i64, now: i64) !void {
        var arena: std.heap.ArenaAllocator = .init(gpa);
        defer arena.deinit();
        const a = arena.allocator();
        try l.look(a, of);
        l.lock();
        for (l.parts.items) |p| {
            p.keys.minute();
            p.data.minute();
        }
        const text = l.textOf(a);
        const over = @divFloor(now, 60) != l.hour;
        if (over) {
            for (l.parts.items) |p| {
                p.keys.deinit();
                p.data.deinit();
                gpa.destroy(p);
            }
            l.parts.clearRetainingCapacity();
            l.hour = @divFloor(now, 60);
        }
        l.unlock();
        if (rooms.space(a, l.dir)) |x| if (x.free < rooms.FULL) return; // (the last that the disk is for)
        const last = try l.beside(a);
        if (!over) return files.write(last, try text); // (a line cut short is left out)
        try files.add(l.path, try text);
        files.remove(last);
        if (@mod(l.hour, 24) == 0) try l.forget(a, now * 60);
    }

    // What the server's processes took, and what the machine has left.
    fn look(l: *Ledger, a: Allocator, of: i64) !void {
        const here = try l.groups(l.owner, a);
        if (l.own) |m| if (here.len > 0) try l.told(1, here[0].leads, m.take(), of);
        const ps = try Processes.read(a);
        const busy = machine(a);
        const disks = try a.alloc(i64, here.len);
        for (disks, here) |*to, h| to.* = rooms.used(a, h.journal) >> 20;
        const i: usize = @intCast(@mod(of, 60));
        l.lock();
        defer l.unlock();
        if (@divFloor(of, 60) != l.hour) return;
        const s = try l.part(0, "");
        var took: std.AutoHashMapUnmanaged(std.c.pid_t, i64) = .empty;
        var ticks: i64 = 0;
        for (try ps.tree(a, std.c.getpid())) |pid| {
            const n = (ps.of.get(pid) orelse continue).ticks;
            try took.put(gpa, pid, n);
            if (l.ticks) |was| ticks += @max(0, n - (was.get(pid) orelse 0));
        }
        if (l.ticks) |*was| {
            // (ticks are hundredths of a second)
            s.own.at(i).* += @divFloor(ticks * 10, 60);
            if (busy > 0) s.other.at(i).* += @divFloor(@max(0, busy - l.busy - ticks) * 10, 60);
            was.deinit(gpa);
        }
        l.ticks = took;
        l.busy = busy;
        const memory_ = memory(a);
        if (memory_.free > 0) {
            s.free.at(i).* = @intCast(memory_.free);
            s.memory_all = @intCast(memory_.all);
        }
        if (rooms.space(a, l.dir)) |x| {
            const free = @max(1, x.free >> 20);
            if (s.disk_free == 0 or free < s.disk_free) s.disk_free = free;
            s.disk_all = x.all >> 20;
        }
        for (here, disks) |h, disk| {
            const p = try l.part(h.number, if (h.leads) "leads" else "backs");
            var size: i64 = 0;
            for (try ps.tree(a, h.pid)) |pid| size += resident(a, pid);
            p.memory = @max(p.memory, size >> 20);
            p.disk = disk;
        }
    }

    // The hour's lines so far. (With the mutex.)
    fn textOf(l: *Ledger, a: Allocator) ![]const u8 {
        var out: std.ArrayList(u8) = .empty;
        for (l.parts.items) |p| {
            const x = Line{
                .t = l.hour * 3600,
                .group = p.group,
                .role = p.role,
                .events = p.events.all(),
                .busy = p.busy.all(),
                .related = p.related.all(),
                .reads = p.reads.all(),
                .longest = p.longest.all(),
                .waits = if (p.waited) &p.waits else &.{},
                .keys = try p.keys.counts(a),
                .data = try p.data.counts(a),
                .of = p.keys.total,
                .of_data = p.data.total,
                .memory = p.memory,
                .disk = p.disk,
                .cores = if (p.group == 0) l.cores else 0,
                .own = p.own.all(),
                .other = p.other.all(),
                .free = p.free.all(),
                .memory_all = p.memory_all,
                .disk_free = p.disk_free,
                .disk_all = p.disk_all,
            };
            try x.write(a, &out);
        }
        return out.items;
    }

    // Leaves out of the file what is too old.
    fn forget(l: *Ledger, a: Allocator, now: i64) !void {
        const text = files.read(a, l.path) catch return;
        var out: std.ArrayList(u8) = .empty;
        for (try parse(a, text, now)) |x| try x.write(a, &out);
        if (out.items.len < text.len) _ = files.replace(a, l.path, out.items);
    }

    /// All that is noted, this hour's too: a list of Line, as JSON.
    pub fn all(l: *Ledger, a: Allocator) ![]const u8 {
        try l.look(a, @divFloor(seconds(), 60));
        l.lock();
        const now = l.textOf(a);
        l.unlock();
        return listOf(a, try std.mem.concat(a, u8, &.{ files.read(a, l.path) catch "", try now }));
    }

    /// Writes what there is.
    pub fn close(l: *Ledger) void {
        l.over = true;
        const now = @divFloor(seconds(), 60);
        l.minute(now, now) catch {};
    }
};

/// What is noted beside a journal, whether its server runs or not: a list of Line, as JSON.
pub fn noted(a: Allocator, journal: []const u8) ![]const u8 {
    const path = try std.mem.concat(a, u8, &.{ journal, ".load" });
    return listOf(a, try std.mem.concat(a, u8, &.{ files.read(a, path) catch "", files.read(a, try std.mem.concat(a, u8, &.{ path, ".now" })) catch "" }));
}

/// raisin serve --load, of a server alone: the exit status.
pub fn reportOf(a: Allocator, journal: []const u8) !i32 {
    var about: []const u8 = "1 server";
    if (files.read(a, try std.mem.concat(a, u8, &.{ journal, ".groups" }))) |text| {
        const is = try std.json.parseFromSliceLeaky(struct { split: []const u8, groups: u32 }, a, text, .{ .ignore_unknown_fields = true });
        about = try std.fmt.allocPrint(a, "1 server, {s}, {d} groups", .{ try @import("keys.zig").optionsOf(a, is.split), is.groups });
    } else |_| {}
    return report(a, try std.fmt.allocPrint(a, "[{{\"server\":\"\",\"lines\":{s}}}]", .{try noted(a, journal)}), about, &.{}, "null", "{}");
}

/// Says what servers noted. sources: load/report.ray's, as JSON.
/// state and rooms: load/balance.ray's, of several servers ("null": there is one).
pub fn report(a: Allocator, sources: []const u8, about: []const u8, away: []const []const u8, state: []const u8, rooms_: []const u8) !i32 {
    const r = program(a) catch |e| return if (e == error.Failed) 1 else e;
    var b: [100]u8 = undefined;
    var q: [40]u8 = undefined;
    const now = seconds();
    var zone = std.mem.tokenizeScalar(u8, @import("zones.zig").answer(&b, try std.fmt.bufPrint(&q, "zone Local {d}", .{now})) orelse "0", ' ');
    const got = r.get(struct { text: []const u8 }, a, "text", .{ Raw{ .text = sources }, about, away, now, std.fmt.parseInt(i64, zone.next() orelse "0", 10) catch 0, Raw{ .text = state }, Raw{ .text = rooms_ } }) catch |e| return if (e == error.Failed) failed(r.why) else e;
    files.put(1, got.text);
    return 0;
}

/// load/main.ray. error.Failed: it is said why.
pub fn program(a: Allocator) !*Raisin {
    const t = try gpa.create(@import("tools.zig").Tools);
    t.* = .{ .a = a, .root = try @import("command.zig").root(a), .engine = engine.Engine.init() };
    const d = try gpa.create(@import("disk.zig").Disk);
    d.* = .{};
    return Raisin.start(t, "load", d) catch |e| {
        if (e == error.Failed) _ = failed(t.why);
        return e;
    };
}

fn failed(why: []const u8) i32 {
    std.debug.print("raisin: --load: {s}\n", .{why});
    return 1;
}

pub const Raw = struct {
    text: []const u8,
    pub fn jsonStringify(x: Raw, w: *std.json.Stringify) !void {
        try w.print("{s}", .{x.text});
    }
};

fn listOf(a: Allocator, text: []const u8) ![]const u8 {
    return std.fmt.allocPrint(a, "{f}", .{std.json.fmt(try parse(a, text, seconds()), .{})});
}

fn parse(a: Allocator, text: []const u8, now: i64) ![]const Line {
    var out: std.ArrayList(Line) = .empty;
    var it = std.mem.splitScalar(u8, text, '\n');
    while (it.next()) |x| {
        const l = std.json.parseFromSliceLeaky(Line, a, x, .{ .ignore_unknown_fields = true }) catch continue;
        if (now - l.t < KEPT) try out.append(a, l);
    }
    return out.items;
}

fn seconds() i64 {
    return @divFloor(files.now(), std.time.ns_per_s);
}

// Which step a wait is of: i is up to 0.1 ms * 10 ** (i * 6 / 40).
fn step(ns: i64) usize {
    var most: f64 = 1e5;
    for (0..WAIT_STEPS) |i| {
        if (@as(f64, @floatFromInt(ns)) <= most) return i;
        most *= 1.4125375446227544;
    }
    return WAIT_STEPS;
}

/// How many cores this server has. RAISIN_CORES=N has it say another number, for tests.
pub fn coresHere() i64 {
    if (files.env("RAISIN_CORES")) |x| if (std.fmt.parseInt(i64, x, 10)) |n| return @max(n, 1) else |_| {};
    return @intCast(std.Thread.getCpuCount() catch 1);
}

// ---- what processes take, and the machine (Linux's /proc; elsewhere nothing is known)

const Processes = struct {
    const Is = struct { parent: std.c.pid_t, ticks: i64 };
    of: std.AutoArrayHashMapUnmanaged(std.c.pid_t, Is) = .empty,

    fn read(a: Allocator) !Processes {
        var x = Processes{};
        var dir = std.Io.Dir.cwd().openDir(files.io, "/proc", .{ .iterate = true }) catch return x;
        defer dir.close(files.io);
        var it = dir.iterate();
        while (it.next(files.io) catch null) |e| {
            const pid = std.fmt.parseInt(std.c.pid_t, e.name, 10) catch continue;
            const text = files.system(a, try std.fmt.allocPrint(a, "/proc/{d}/stat", .{pid})) catch continue;
            // (after its name, in parentheses: the state, the parent, ..., and 11 and 12 on, what it took as user and system)
            var words = std.mem.tokenizeAny(u8, text[(std.mem.lastIndexOfScalar(u8, text, ')') orelse continue) + 1 ..], " \n");
            var is = Is{ .parent = 0, .ticks = 0 };
            var i: usize = 0;
            while (words.next()) |w| : (i += 1) switch (i) {
                1 => is.parent = std.fmt.parseInt(std.c.pid_t, w, 10) catch 0,
                11, 12 => is.ticks += std.fmt.parseInt(i64, w, 10) catch 0,
                13 => break,
                else => {},
            };
            try x.of.put(a, pid, is);
        }
        return x;
    }

    // It, those that it started, and so on.
    fn tree(x: *const Processes, a: Allocator, pid: std.c.pid_t) ![]const std.c.pid_t {
        var out: std.ArrayList(std.c.pid_t) = .empty;
        try out.append(a, pid);
        var i: usize = 0;
        while (i < out.items.len) : (i += 1) for (x.of.keys(), x.of.values()) |p, is| if (is.parent == out.items[i]) try out.append(a, p);
        return out.items;
    }
};

// Bytes of memory that a process has.
fn resident(a: Allocator, pid: std.c.pid_t) i64 {
    const text = files.system(a, std.fmt.allocPrint(a, "/proc/{d}/statm", .{pid}) catch return 0) catch return 0;
    var words = std.mem.tokenizeScalar(u8, text, ' ');
    _ = words.next();
    return (std.fmt.parseInt(i64, words.next() orelse "", 10) catch 0) * std.heap.pageSize();
}

// The ticks that the machine's cores worked so far; 0: not known.
fn machine(a: Allocator) i64 {
    const text = files.system(a, "/proc/stat") catch return 0;
    var words = std.mem.tokenizeScalar(u8, text[0 .. std.mem.indexOfScalar(u8, text, '\n') orelse return 0], ' ');
    if (!eql(u8, words.next() orelse "", "cpu")) return 0;
    var n: i64 = 0;
    for (0..8) |i| { // (user nice system idle iowait irq softirq steal)
        const v = std.fmt.parseInt(i64, words.next() orelse break, 10) catch 0;
        if (i != 3 and i != 4) n += v;
    }
    return n;
}

/// In MB: what the system could give without swapping, or what is left of the container's limit if that is
/// less; and all. 0: not known.
pub fn memory(a: Allocator) struct { free: u64, all: u64 } {
    var free: u64 = 0;
    var total: u64 = 0;
    if (files.system(a, "/proc/meminfo")) |text| {
        inline for (.{ "MemAvailable:", "MemTotal:" }, .{ &free, &total }) |name, to| if (std.mem.indexOf(u8, text, name)) |i| {
            var words = std.mem.tokenizeAny(u8, text[i..], " \n");
            _ = words.next();
            to.* = (std.fmt.parseInt(u64, words.next() orelse "", 10) catch 0) / 1024;
        };
    } else |_| {}
    const number = struct {
        fn number(b: Allocator, path: []const u8) u64 {
            const text = files.system(b, path) catch return 0;
            return (std.fmt.parseInt(u64, std.mem.trim(u8, text, " \n"), 10) catch 0) >> 20; // ("max": 0)
        }
    }.number;
    const most = number(a, "/sys/fs/cgroup/memory.max");
    if (most > 0) {
        const left = @max(1, most -| number(a, "/sys/fs/cgroup/memory.current"));
        if (free == 0 or left < free) free = left;
        if (total == 0 or most < total) total = most;
    }
    return .{ .free = free, .all = total };
}
