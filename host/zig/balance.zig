//! Work that moves to the servers that have room (EXTENSIONS.md, "Moving work by itself"; design/balance.md).
//!
//! What is to change, load/balance.ray says, of all that the servers noted (load.zig) and what they have left (room.zig). That
//! may take many seconds, so a process of its own asks it: `raisin serve --balance=now`, and the same
//! started by a server (--%balance=night, by the one that leads the others, each hour; --%balance=room, by one whose disk or
//! memory is low). It asks the server that leads for the change then, which only makes it if nothing has moved meanwhile.
const std = @import("std");
const files = @import("files.zig");
const clusters = @import("cluster.zig");
const Cluster = clusters.Cluster;
const copies = @import("copies.zig");
const load = @import("load.zig");
const Room = @import("room.zig").Room;
const fronts = @import("fronts.zig");

const Allocator = std.mem.Allocator;
const gpa = std.heap.c_allocator;
const eql = std.mem.eql;
const clock = copies.clock;

/// Who asks: a person, or a server for the change of the night, or for more room.
pub const When = enum { now, night, room };
pub const STARTED = "--%balance=";

const NONE = 3; // the exit status: nothing is to change
const LOOKS = 6; // how often it is to be found low before something moves
const HOUR = 3600_000; // ms

fn say(comptime f: []const u8, args: anytype) void {
    std.debug.print("raisin: " ++ f ++ "\n", args);
}

const Raw = load.Raw;

/// What the servers agreed on, as load/balance.ray wants it. x: what the one that leads them said.
pub fn stateOf(a: Allocator, pool: *clusters.Pool, key: @import("link.zig").Key, x: clusters.About) ![]const u8 {
    const Known = struct { address: []const u8, cores: u32 };
    var servers: std.ArrayList(Known) = .empty;
    if (x.split.len > 0) {
        const got = try clusters.questionTo(pool, a, x.leader, 0, key, .{ .op = .list });
        if (!got.leads) return error.Closed;
        const l = try std.json.parseFromSliceLeaky(fronts.List, a, got.text, .{ .ignore_unknown_fields = true });
        for (l.servers) |s| if (!s.leaving) try servers.append(a, .{ .address = s.address, .cores = s.cores });
        const groups = try a.alloc([]const []const u8, l.groups.len);
        for (groups, l.groups) |*to, g| to.* = g.copies;
        return std.fmt.allocPrint(a, "{f}", .{std.json.fmt(.{ .servers = servers.items, .groups = groups, .names = true, .moves = l.moves, .off = !l.balance, .split = true, .spreads = std.mem.indexOf(u8, l.split, ",spread=") != null, .backups = l.backups, .divisions = l.divisions, .undivided = l.undivided }, .{})});
    }
    for (x.plan.servers) |s| try servers.append(a, .{ .address = copies.addressOf(s), .cores = 0 });
    var all: std.ArrayList([]const u8) = .empty; // the one that leads, those that run it too, and the others
    try all.append(a, x.leader);
    for ([_]bool{ false, true }) |keeps| for (x.plan.copies.map.keys()) |s| {
        const at = copies.addressOf(s);
        if (!eql(u8, at, x.leader) and isIn(x.plan.keeps, s) == keeps) try all.append(a, at);
    };
    return std.fmt.allocPrint(a, "{f}", .{std.json.fmt(.{ .servers = servers.items, .groups = &[_][]const []const u8{all.items}, .names = false, .moves = x.plan.moves, .off = !x.plan.balance, .split = false, .spreads = false, .backups = x.plan.backups, .divisions = &[0]fronts.Division{}, .undivided = "" }, .{})});
}

fn isIn(all: []const []const u8, name: []const u8) bool {
    for (all) |x| if (eql(u8, x, name)) return true;
    return false;
}

/// raisin serve --balance=now, or what a server started: the exit status. x: what the one that leads said.
pub fn run(a: Allocator, pool: *clusters.Pool, key: @import("link.zig").Key, x: clusters.About, when: When) !i32 {
    const state = stateOf(a, pool, key, x) catch |e| {
        say("--balance: {s} can't be asked: {s}", .{ x.leader, files.why(e) });
        return 1;
    };
    const all = try clusters.loadsOf(a, pool, key, x);
    if (all.gone.len > 0 and when != .room) {
        if (when == .now) say("--balance: nothing can be moved now: {s} is away", .{all.gone[0]});
        return 1;
    }
    const r = load.program(a) catch |e| return if (e == error.Failed) 1 else e;
    const Next = struct { change: ?copies.Moved, said: []const u8, judged: ?struct { at: i64, group: u32, then: []const u8, back: bool }, was: []const []const u8, copies: []const []const u8, half: ?struct { goes: []const []const u8, stays: []const []const u8, only: []const u8 } };
    const now = @divFloor(files.now(), std.time.ns_per_s);
    var cant: []const u8 = "";
    const got = while (true) {
        const got = r.get(Next, a, "next", .{ Raw{ .text = all.sources }, Raw{ .text = state }, Raw{ .text = all.rooms }, now, @tagName(when), cant }) catch |e| {
            if (e != error.Failed) return e;
            say("--balance: {s}", .{r.why});
            return 1;
        };
        const h = got.half orelse break got;
        const text = try std.fmt.allocPrint(a, "{f}", .{std.json.fmt(.{ .goes = h.goes, .stays = h.stays, .only = h.only, .change = got.change, .judged = got.judged }, .{ .emit_strings_as_arrays = false })});
        const y = clusters.questionTo(pool, a, x.leader, 0, key, .{ .op = .divide, .n = got.change.?.group, .text = text }) catch |e| {
            say("--balance: {s} can't be asked: {s}", .{ x.leader, files.why(e) });
            return 1;
        };
        if (y.leads and y.why.len == 0) {
            if (when == .now) files.put(1, try std.fmt.allocPrint(a, "{s}\n", .{got.said}));
            return 0;
        }
        // (what is in the program's way is there each night: something else may help meanwhile)
        cant = if (y.leads) y.why else "another server leads by now: ask again";
        say("servers: {s}", .{cant});
    };
    if (got.change != null or got.judged != null) {
        const text = try std.fmt.allocPrint(a, "{f}", .{std.json.fmt(.{ .change = got.change, .judged = got.judged, .was = got.was, .copies = got.copies }, .{})});
        const y = clusters.questionTo(pool, a, x.leader, 0, key, .{ .op = .move, .text = text }) catch |e| {
            say("--balance: {s} can't be asked: {s}", .{ x.leader, files.why(e) });
            return 1;
        };
        if (!y.leads or y.why.len > 0) {
            if (when == .now) say("--balance: {s}", .{if (y.leads) y.why else "another server leads by now: ask again"});
            return 1;
        }
    }
    if (when == .now) {
        files.put(1, try std.fmt.allocPrint(a, "{s}\n", .{got.said}));
        return @intFromBool(eql(u8, got.said, "the servers have --balance=off"));
    }
    if (got.change == null and when == .room and got.said.len > 0) say("{s}", .{got.said});
    return if (got.change != null) 0 else NONE;
}

/// What a server does about its room, and for others' as it leads them.
pub const Keeper = struct {
    k: *Cluster,
    room: *Room,
    program: []const u8,
    front: ?*fronts.Fronts = null, // of groups
    ends: *const fn (*Keeper) void, // this server is to end
    looks: usize = 0, // how often something was low
    from: i64 = 0, // when it may be asked again for more room
    night: i64 = 0, // the hour that was looked at
    stays: bool = false,
    refused: i64 = 0, // since when the others can't go on without it, if they can't
    works: std.atomic.Value(bool) = .init(false), // is a process at it?
    status: std.atomic.Value(i32) = .init(-1), // that one's, once it is over

    pub fn start(x: *Keeper) !void {
        x.k.room = x.room;
        (try std.Thread.spawn(.{ .stack_size = 2 << 20 }, watch, .{x})).detach();
    }

    fn watch(x: *Keeper) void {
        while (true) {
            var arena: std.heap.ArenaAllocator = .init(gpa);
            defer arena.deinit();
            x.room.look(say);
            x.acts(arena.allocator()) catch {};
            x.room.rest();
        }
    }

    fn acts(x: *Keeper, a: Allocator) !void {
        const k = x.k;
        const leader = k.leader();
        const disk = x.room.level.load(.acquire);
        const memory = x.room.memory.load(.acquire);
        if (disk != .critical) {
            x.stays = false;
            x.refused = 0;
        }
        x.looks = if (disk == .ok and memory == .ok) 0 else x.looks + 1;
        if (x.looks == 0) x.from = 0;
        if (leader.len == 0) return;
        const about = clusters.questionTo(&k.pool, a, leader, 0, k.key, .{ .op = .about }) catch return;
        if (!about.leads or about.plan.servers.len < 2 and x.front == null) return;
        if (disk == .critical and !x.stays) {
            const left = try @import("room.zig").amount(a, x.room.free.load(.acquire));
            if (try x.without(a, about)) {
                say("the disk is nearly full ({s} free): this server hands what it leads to the others, and ends", .{left});
                x.ends(x);
                return;
            }
            // (what is under way, as a group's change of servers, soon isn't)
            const now = files.now();
            if (x.refused == 0) x.refused = now;
            if (now - x.refused < 15 * std.time.ns_per_s) return;
            say("the disk is nearly full ({s} free), but the others can't go on without this server: it stays, and events are refused here", .{left});
            x.stays = true;
        }
        const on = if (x.front) |f| (f.now() orelse return).balance else about.plan.balance;
        if (!on) return;
        if (disk != .ok) x.clears(a, about) catch {};
        const now = clock();
        const status = x.status.swap(-1, .acq_rel);
        // (what moves takes a while to leave, so the next is after some more looks)
        if (status == NONE) x.from = now + HOUR else if (status >= 0) x.looks = @min(x.looks, 1);
        const critical = disk == .critical or memory == .critical;
        if (x.looks >= @as(usize, if (critical) 2 else LOOKS) and now >= x.from) return x.begin(.room, leader);
        if (!eql(u8, leader, k.address)) return;
        const minute = @divFloor(files.now(), 60 * std.time.ns_per_s);
        const hour = @divFloor(minute, 60);
        // (not all clusters in the same minute; and not before the last hour is noted)
        if (hour == x.night or @mod(minute, 60) < 5 + @as(i64, @intCast(std.hash.Wyhash.hash(0, k.address) % 20))) return;
        x.night = hour;
        x.begin(.night, leader);
    }

    // Can the others go on without this server, if it ends now?
    fn without(x: *Keeper, a: Allocator, about: clusters.About) !bool {
        const k = x.k;
        if (x.front != null) {
            const y = try clusters.questionTo(&k.pool, a, about.leader, 0, k.key, .{ .op = .without, .name = k.address });
            return y.leads and y.why.len == 0;
        }
        var has = false;
        var there: usize = 0;
        for (about.plan.copies.map.keys(), about.plan.copies.map.values()) |name, is| {
            if (is == .hears) return false;
            if (eql(u8, copies.addressOf(name), k.address)) {
                has = true;
            } else if (!isIn(about.away, name)) there += 1;
        }
        const n = about.plan.copies.map.count();
        return has and (2 * there > n or n == 2 and there == 1);
    }

    // While the disk is low: deletes what is left of what went to other servers, once those have all of it and are there.
    fn clears(x: *Keeper, a: Allocator, about: clusters.About) !void {
        if (x.front) |f| {
            const l = f.now() orelse return;
            const away = try f.away(a);
            for (l.groups, 1..) |g, n| {
                for (g.copies) |s| {
                    if (eql(u8, s, x.k.address) or isIn(away, s)) break;
                } else x.clear(a, try std.fmt.allocPrint(a, "{s}.group{d}.left", .{ f.f.journal, n }));
            }
        } else {
            for (about.plan.copies.map.keys(), about.plan.copies.map.values()) |s, is| if (is == .hears or eql(u8, copies.addressOf(s), x.k.address)) return;
            if (about.away.len == 0) x.clear(a, try std.fmt.allocPrint(a, "{s}.left", .{x.k.journal}));
        }
    }

    fn clear(_: *Keeper, a: Allocator, left: []const u8) void {
        if (!files.exists(left)) return;
        clusters.removeAll(a, left) catch |e| return say("{s} can't be deleted: {s}", .{ left, files.why(e) });
        say("the disk is low: {s} is deleted, which this server had before that went to others", .{left});
    }

    fn begin(x: *Keeper, when: When, leader: []const u8) void {
        if (x.works.swap(true, .acq_rel)) return;
        const y = gpa.create(Asking) catch return x.works.store(false, .release);
        y.* = .{ .x = x, .when = when, .leader = gpa.dupe(u8, leader) catch "" };
        (std.Thread.spawn(.{ .stack_size = 1 << 20 }, Asking.work, .{y}) catch return x.works.store(false, .release)).detach();
    }

    const Asking = struct {
        x: *Keeper,
        when: When,
        leader: []const u8,

        fn work(y: *Asking) void {
            const status = y.ask() catch |e| blk: {
                say("balancing can't be asked for: {s}", .{files.why(e)});
                break :blk NONE;
            };
            if (y.when == .room) y.x.status.store(status, .release);
            y.x.works.store(false, .release);
            gpa.free(y.leader);
            gpa.destroy(y);
        }

        fn ask(y: *Asking) !i32 {
            var arena: std.heap.ArenaAllocator = .init(gpa);
            defer arena.deinit();
            const a = arena.allocator();
            const k = y.x.k;
            const how = [_][]const u8{ try std.fmt.allocPrint(a, STARTED ++ "{s}", .{@tagName(y.when)}), try std.fmt.allocPrint(a, "--join={s}", .{y.leader}), try std.fmt.allocPrint(a, "--cluster={s}", .{k.file.path}) };
            const own = [_][]const u8{try @import("engine.zig").ownPath(a)};
            var child = try std.process.spawn(files.io, .{ .argv = try std.mem.concat(a, []const u8, if (@import("engine.zig").native) &.{ &own, &how } else &.{ &own, &.{"serve"}, &how, &.{y.x.program} }) });
            return switch (try child.wait(files.io)) {
                .exited => |n| n,
                else => 1,
            };
        }
    };
};
