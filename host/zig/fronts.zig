//! Groups of events on several servers (design/clusters.md): what the server in front of
//! some groups (groups.zig) has to do with the others. They agree on a list, of the servers and of the
//! groups that each has a copy of, as copies of a program do on its journal (cluster.zig): the list's last line
//! counts. The one that leads the list decides, by cluster/list.ray. Each has the
//! copies here that the list says, a process each, and sees to it that the groups led here are copied to
//! the right servers. Requests for a group that isn't here go to a server that has it.
const std = @import("std");
const files = @import("files.zig");
const web = @import("web.zig");
const h2 = @import("h2.zig");
const clusters = @import("cluster.zig");
const copies = @import("copies.zig");
const links = @import("link.zig");
const disk = @import("disk.zig");
const Tools = @import("engine.zig").Tools;
const engine = @import("engine.zig").own;
const Raisin = @import("system.zig").Raisin;
const Passer = @import("pass.zig").Passer;
const keys_ = @import("keys.zig");
const groups = @import("groups.zig");
const divide = @import("divide.zig");
const Front = groups.Front;
const Group = groups.Group;
const Cluster = clusters.Cluster;
const Work = clusters.Work;
const c = std.c;

const Allocator = std.mem.Allocator;
const gpa = std.heap.c_allocator;
const eql = std.mem.eql;
const clock = copies.clock;
const pause = copies.pause;

const EVERY = 200; // ms: between what a server says of itself
const AWAY = 2000; // ms: one that said nothing for so long
const CALM = 1000; // ms: ... since nobody came or went, until groups move
const HOLDING = 2000; // ms: how long a request waits for a group that can't be reached

const Server = struct { address: []const u8, cores: u32, leaving: bool, rests: u32 = 0 };
const Place = struct { copies: []const []const u8, founded: bool };
/// A group that is divided, or was. (list.ray says what that is.)
pub const Division = struct {
    of: u32,
    new: u32,
    at: i64,
    goes: []const []const u8 = &.{},
    stays: []const []const u8 = &.{},
    only: []const u8 = "",
    named: u8 = 0,
    going: bool = false,
    done: bool = false,

    pub fn split(d: *const Division) divide.Split {
        return .{ .new = d.new, .goes = d.goes, .stays = d.stays, .only = d.only, .named = d.named };
    }
};

/// The newest of these that group k is a half of: the new group's number, or 0.
pub fn epochOf(all: []const Division, k: u32) u32 {
    var out: u32 = 0;
    for (all) |d| if (d.done and (d.of == k or d.new == k)) {
        out = d.new;
    };
    return out;
}

/// cluster/list.ray's.
pub const List = struct {
    divisions: []const Division = &.{},
    undivided: []const u8 = "",
    split: []const u8, backups: u32, replace_after: u32 = clusters.REPLACE_AFTER, balance: bool = true, evens: bool = true, moves: []const copies.Moved = &.{}, servers: []const Server, groups: []const Place,

    /// How many groups there were before any was divided: a key's hash is of these.
    pub fn base(l: *const List) u32 {
        return @intCast(l.groups.len - l.divisions.len);
    }

    /// The division that isn't done yet: there is one at a time.
    pub fn pending(l: *const List) ?*const Division {
        if (l.divisions.len == 0) return null;
        const d = &l.divisions[l.divisions.len - 1];
        return if (d.done) null else d;
    }

    // The first group that group k came of, by divisions.
    fn rootOf(l: *const List, k: u32) u32 {
        var at = k;
        while (at > l.base()) at = l.divisions[at - l.base() - 1].of;
        return at;
    }
};

/// What a server says of itself: the groups that it leads, by number, who has each by now, itself first, and which of these only keep the journal.
const Report = struct { cores: u32, run: u32, release: []const u8 = "", has: std.json.ArrayHashMap([]const []const u8), keeps: std.json.ArrayHashMap([]const []const u8), half: std.json.ArrayHashMap([]const u8) = .{}, changing: bool = false };
/// What it is told: who is there, and who leads each group, or "".
const Table = struct { alive: []const []const u8 = &.{}, leads: []const []const u8 = &.{}, release: []const u8 = "" };

const Heard = struct { at: i64, text: []const u8, since: i64 = 0 };

const Asked = struct {
    what: enum { text, remove, backups, replace_after, rest, split, balance, move, without, divide },
    was: []const u8 = "", // of split: how it was until now
    name: []const u8 = "",
    n: u32 = 0,
    a: Allocator,
    text: []const u8 = "",
    why: []const u8 = "",
    done: std.Io.Event = .unset,
};

const Raw = struct {
    text: []const u8,
    pub fn jsonStringify(x: Raw, w: *std.json.Stringify) !void {
        try w.print("{s}", .{x.text});
    }
};

const Far = struct { target: h2.Target, x: *Fronts, group: u16 };

fn say(comptime f: []const u8, args: anytype) void {
    std.debug.print("raisin: " ++ f ++ "\n", args);
}

fn isIn(all: []const []const u8, address: []const u8) bool {
    for (all) |x| if (eql(u8, x, address)) return true;
    return false;
}

pub const Fronts = struct {
    f: *Front,
    k: *Cluster = undefined,
    journal: []const u8, // the list's
    work: Work = .{ .changed = changed, .pack = pack, .dies = dies, .page = page_, .removed = removed, .spare = spare, .hands = hands, .noted = noted, .asked = asked, .calls = calls, .group = connects },
    inside: h2.Server = undefined, // for other fronts' requests
    first: ?List = null, // what the list begins with, if this server is the first
    backups: ?u32 = null, // what is to be from now on
    pass: []const []const u8 = &.{}, // what each group is given
    mutex: std.Io.Mutex = .init,
    more: std.Io.Condition = .init, // for follow, and for those who wait for a list
    news: bool = false,
    packings: std.ArrayList(*clusters.Packing) = .empty,
    // (these stay where they are, as there are few)
    text: []const u8 = "",
    list: ?*const List = null,
    table: *const Table = &.{},
    heard: std.StringArrayHashMapUnmanaged(Heard) = .empty,
    asks: std.ArrayList(*Asked) = .empty,
    think: std.Io.Condition = .init,
    fars: std.StringHashMapUnmanaged(*Far) = .empty,
    run_id: u32 = 0,
    fits: clusters.Fits = .{ .ask = fitsIn },
    opened: std.atomic.Value(bool) = .init(false), // does it take requests?
    undivided: struct { at: i64 = 0, why: []const u8 = "" } = .{}, // why a group that is led here can't be divided, as it said (with mutex)

    fn lock(x: *Fronts) void {
        x.mutex.lockUncancelable(files.io);
    }

    fn unlock(x: *Fronts) void {
        x.mutex.unlock(files.io);
    }

    /// This server is one of them then. error.Failed: k.why, or why.
    pub fn enter(f: *Front, journal: []const u8, split: []const u8, n: u32, root: []const u8, why: *[]const u8) !*Fronts {
        const x = try gpa.create(Fronts);
        x.* = .{ .f = f, .journal = try std.fmt.allocPrint(gpa, "{s}.servers", .{journal}), .backups = f.o.among.backups };
        x.run_id = @intCast(@mod(files.now(), 1 << 30) * 2 + 1);
        x.inside = .{ .fd = -1, .handler = &f.client, .ordered = true };
        var o = f.o.among;
        o.every = true;
        o.fits = &x.fits;
        o.backups = null;
        x.k = try Cluster.enter(gpa, o, try @import("serve.zig").where(gpa, &f.o), x.journal, root, &x.work, why);
        if (split.len > 0) {
            const own = try gpa.alloc([]const u8, 1);
            own[0] = x.k.address;
            const all = try gpa.alloc(Place, n);
            @memset(all, .{ .copies = own, .founded = false });
            const servers = try gpa.alloc(Server, 1);
            servers[0] = .{ .address = x.k.address, .cores = 0, .leaving = false };
            x.first = .{ .split = try gpa.dupe(u8, split), .backups = x.backups orelse 2, .replace_after = x.f.o.among.replace_after orelse clusters.REPLACE_AFTER, .balance = (f.o.among.balance orelse 1) > 0, .servers = servers, .groups = all };
        }
        try x.load();
        x.k.takesPart(true);
        for ([_]*const fn (*Fronts) void{ follows, governs, cares }) |does| (try std.Thread.spawn(.{ .stack_size = 4 << 20 }, run, .{ x, does })).detach();
        changed(&x.work);
        return x;
    }

    // (asked before it is one of them)
    fn fitsIn(y: *const clusters.Fits, a: Allocator, x: *const clusters.About) anyerror!?[]const u8 {
        const f = @as(*const Fronts, @alignCast(@fieldParentPtr("fits", y))).f;
        f.unfit(a, x.split, x.base) catch |e| return if (e == error.Failed) f.why else e;
        return null;
    }

    fn run(x: *Fronts, does: *const fn (*Fronts) void) void {
        does(x);
    }

    /// The list, once there is one.
    pub fn wait(x: *Fronts) *const List {
        x.lock();
        defer x.unlock();
        while (true) {
            if (x.list) |l| return l;
            x.more.waitUncancelable(files.io, &x.mutex);
        }
    }

    pub fn now(x: *Fronts) ?*const List {
        x.lock();
        defer x.unlock();
        return x.list;
    }

    fn tableNow(x: *Fronts) *const Table {
        x.lock();
        defer x.unlock();
        return x.table;
    }

    /// Does this server lead the others?
    pub fn leads(x: *Fronts) bool {
        return x.k.takes();
    }

    fn die(x: *Fronts, why: []const u8) void {
        say("servers: {s}", .{why});
        x.f.notes('x');
    }

    // ---- the list, as a thread of its own follows it

    fn of(w: *Work) *Fronts {
        return @alignCast(@fieldParentPtr("work", w));
    }

    fn changed(w: *Work) void {
        const x = of(w);
        x.lock();
        defer x.unlock();
        x.news = true;
        x.more.broadcast(files.io);
    }

    fn pack(w: *Work, p: *clusters.Packing) void {
        const x = of(w);
        x.lock();
        defer x.unlock();
        x.packings.append(gpa, p) catch return p.done.set(files.io);
        x.more.broadcast(files.io);
    }

    fn dies(w: *Work, why: []const u8) void {
        of(w).die(why);
    }

    fn removed(w: *Work) void {
        const x = of(w);
        say("servers: {s} was removed: this server ends", .{x.k.address});
        x.k.forgets();
        x.f.notes('r');
    }

    fn spare(_: *Work) void {} // (each server has the list)

    fn hands(w: *Work) void {
        const x = of(w);
        const k = x.k;
        if (!k.takes()) return;
        k.successor();
        k.handing.store(true, .release);
        k.leads.store(false, .release);
        if (k.handOver()) {
            const until = clock() + 2000;
            while (k.copies.?.now().role == .leader and clock() < until) pause(2);
        }
        k.handing.store(false, .release);
        changed(w);
    }

    /// This server ends: another leads the list, and none waits for this one.
    pub fn leaves(x: *Fronts) void {
        hands(&x.work);
        x.k.handing.store(true, .release);
        x.k.leaves();
        x.k.copies.?.stop();
    }

    fn follows(x: *Fronts) void {
        x.follow() catch |e| x.die(if (e == error.Failed) x.k.why else files.why(e));
    }

    fn follow(x: *Fronts) !void {
        const k = x.k;
        while (true) {
            x.lock();
            while (!x.news and x.packings.items.len == 0) x.more.waitUncancelable(files.io, &x.mutex);
            x.news = false;
            var some = x.packings;
            x.packings = .empty;
            x.unlock();
            defer some.deinit(gpa);
            while (true) {
                var arena: std.heap.ArenaAllocator = .init(gpa);
                defer arena.deinit();
                const a = arena.allocator();
                if (k.lacks.load(.acquire)) {
                    k.leads.store(false, .release);
                    try k.refetch();
                    try x.load();
                    continue;
                }
                const given = k.given.load(.acquire);
                const all = try k.copies.?.after(a, given, 1000);
                if (all.len > 0) {
                    var out: std.ArrayList(u8) = .empty;
                    var last: []const u8 = "";
                    for (all) |e| if (e.kind == .line) {
                        try out.print(a, "{s}\n", .{e.text});
                        last = e.text;
                    };
                    if (out.items.len > 0) try x.write(a, out.items);
                    if (last.len > 0) try x.take(last);
                    k.given.store(given + all.len, .release);
                    continue;
                }
                const is = k.copies.?.now();
                k.leads.store(is.role == .leader and given >= is.first and !k.handing.load(.acquire), .release);
                if (k.mayDrop()) |n| {
                    try x.write(a, "");
                    try k.copies.?.drop(n);
                }
                break;
            }
            for (some.items) |p| k.packs(p, if (files.stat(x.journal)) |st| st.size else 0);
        }
    }

    // (what is there is on disk then)
    fn write(x: *Fronts, a: Allocator, text: []const u8) !void {
        const fd = c.open(try a.dupeSentinel(u8, x.journal, 0), .{ .ACCMODE = .WRONLY, .CREAT = true, .APPEND = true, .CLOEXEC = true }, @as(c.mode_t, 0o600));
        if (fd < 0) return error.InputOutput;
        defer _ = c.close(fd);
        var rest = text;
        while (rest.len > 0) {
            const n = c.write(fd, rest.ptr, rest.len);
            if (n <= 0) return error.InputOutput;
            rest = rest[@intCast(n)..];
        }
        if (c.fsync(fd) != 0) return error.InputOutput;
    }

    // The list is the last line of its journal.
    fn load(x: *Fronts) !void {
        const all = std.mem.trimEnd(u8, files.read(gpa, x.journal) catch "", "\n");
        const last = all[if (std.mem.lastIndexOfScalar(u8, all, '\n')) |i| i + 1 else 0..];
        if (last.len > 0) try x.take(last);
    }

    fn take(x: *Fronts, text: []const u8) !void {
        const own = try gpa.dupe(u8, text);
        const l = try gpa.create(List);
        var arena: std.heap.ArenaAllocator = .init(gpa); // (stays)
        l.* = try std.json.parseFromSliceLeaky(List, arena.allocator(), own, .{ .ignore_unknown_fields = true });
        const all_ = try std.fmt.allocPrint(arena.allocator(), "{f}", .{std.json.fmt(l.*, .{})}); // (with what another version didn't write)
        x.lock();
        defer x.unlock();
        x.text = all_;
        x.list = l;
        x.more.broadcast(files.io);
    }

    // ---- what it says next, while this server leads the others

    fn governs(x: *Fronts) void {
        x.govern() catch |e| x.die(files.why(e));
    }

    const Next = struct { list: ?List = null, gone: []const u8 = "", why: []const u8 = "" };

    fn govern(x: *Fronts) !void {
        const k = x.k;
        const t = try gpa.create(Tools);
        t.* = @import("engine.zig").toolsOf(gpa, k.root);
        const d = try gpa.create(disk.Disk);
        d.* = .{};
        const r = Raisin.start(t, "cluster", d) catch |e| return if (e == error.Failed) x.die(t.why) else e;
        var there: []const u8 = "";
        var since = clock();
        var led = since; // when this one began to lead the others
        while (true) {
            x.lock();
            if (x.asks.items.len == 0) x.think.waitTimeout(files.io, &x.mutex, .{ .duration = .{ .raw = .fromMilliseconds(EVERY), .clock = .awake } }) catch {};
            var some = x.asks;
            x.asks = .empty;
            x.unlock();
            defer some.deinit(gpa);
            defer for (some.items) |q| q.done.set(files.io);
            if (!k.takes()) {
                for (some.items) |q| q.why = "this server doesn't lead the others any more";
                since = clock();
                led = since;
                continue;
            }
            var arena: std.heap.ArenaAllocator = .init(gpa);
            defer arena.deinit();
            const a = arena.allocator();
            if (x.now() == null) {
                if (x.first) |l| _ = try x.agrees(a, l);
                continue;
            }
            const said = try x.reports(a);
            if (!eql(u8, said.names, there)) {
                gpa.free(there);
                there = try gpa.dupe(u8, said.names);
                since = clock();
            }
            const reports_ = Raw{ .text = said.text };
            // (one that has only begun to lead hasn't heard of all: it would say that they are away)
            if (some.items.len > 0 and clock() - led < CALM and said.count < x.now().?.servers.len) {
                {
                    x.lock();
                    defer x.unlock();
                    try x.asks.insertSlice(gpa, 0, some.items);
                }
                some.clearRetainingCapacity();
                pause(20);
                continue;
            }
            for (some.items) |q| {
                const list = Raw{ .text = x.text };
                if (q.what == .text) {
                    const got = r.get(struct { text: []const u8 }, a, "list_text", .{ list, reports_, try keys_.optionsOf(a, x.now().?.split), Raw{ .text = said.since } }) catch |e| return x.failed(r, e);
                    q.text = try q.a.dupe(u8, got.text);
                    continue;
                }
                const got = r.get(Next, a, "asked_list", .{ list, reports_, @tagName(q.what), q.name, q.n, if (q.what == .move or q.what == .divide) "" else q.was, Raw{ .text = if (q.what == .move) q.was else "null" }, Raw{ .text = if (q.what == .divide) q.was else "null" } }) catch |e| return x.failed(r, e);
                q.why = try q.a.dupe(u8, got.why);
                if (got.why.len == 0 and !try x.agrees(a, got.list.?)) q.why = "this server doesn't lead the others any more";
            }
            const plan = (try k.copies.?.servers(a)).plan;
            const members = try a.alloc([]const u8, plan.servers.len);
            for (members, plan.servers) |*to, s| to.* = copies.addressOf(s);
            const got = r.get(Next, a, "next_list", .{ Raw{ .text = x.text }, members, reports_, try x.lost(a, led), clock() - since > CALM }) catch |e| return x.failed(r, e);
            if (got.list) |l| _ = try x.agrees(a, l);
            if (got.gone.len > 0) try k.copies.?.ask(.remove, got.gone, 0);
        }
    }

    fn failed(x: *Fronts, r: *Raisin, e: anyerror) void {
        x.die(if (e == error.Failed) r.why else files.why(e));
    }

    // Has the servers agree on that list: whether they did.
    fn agrees(x: *Fronts, a: Allocator, l: List) !bool {
        const text = try std.fmt.allocPrint(a, "{f}", .{std.json.fmt(l, .{ .emit_strings_as_arrays = false })});
        if (eql(u8, text, x.text)) return true;
        const p = try x.k.copies.?.propose(.line, text, true);
        const n = x.k.copies.?.agree(p) orelse return false;
        changed(&x.work);
        while (x.k.given.load(.acquire) < n and !x.k.lacks.load(.acquire)) pause(1);
        return true;
    }

    // Those that are away for longer than --replace-after, as far as this one knows, which leads since led.
    fn lost(x: *Fronts, a: Allocator, led: i64) ![]const []const u8 {
        const l = x.now().?;
        var out: std.ArrayList([]const u8) = .empty;
        x.lock();
        defer x.unlock();
        if (l.replace_after > 0) for (l.servers) |s| {
            const at = if (x.heard.get(s.address)) |h| @max(h.at, led) else led;
            if (clock() - at > @max(l.replace_after, AWAY)) try out.append(a, s.address);
        };
        return out.items;
    }

    const Said = struct { text: []const u8, names: []const u8, count: usize, since: []const u8 };

    // What those that are there said last, for list.ray; and who they are.
    fn reports(x: *Fronts, a: Allocator) !Said {
        var out: std.ArrayList(u8) = .empty;
        var names: std.ArrayList(u8) = .empty;
        var gone: std.ArrayList(u8) = .empty;
        const at = clock();
        var count: usize = 0;
        x.lock();
        defer x.unlock();
        for (x.heard.keys(), x.heard.values()) |name, *h| {
            if (at - h.at > AWAY) {
                if (h.since == 0) h.since = @divFloor(files.now(), std.time.ns_per_s);
                const s = @mod(h.since, 86400);
                try gone.print(a, "{s}{f}:\" since {d:0>2}:{d:0>2}:{d:0>2} UTC\"", .{ if (gone.items.len > 0) "," else "", std.json.fmt(name, .{}), @as(u64, @intCast(@divFloor(s, 3600))), @as(u64, @intCast(@mod(@divFloor(s, 60), 60))), @as(u64, @intCast(@mod(s, 60))) });
                continue;
            }
            h.since = 0;
            count += 1;
            try out.print(a, "{s}{f}:{s}", .{ if (out.items.len > 0) "," else "", std.json.fmt(name, .{}), h.text });
            try names.print(a, "{s} ", .{name});
        }
        return .{ .text = try std.fmt.allocPrint(a, "{{{s}}}", .{out.items}), .names = names.items, .count = count, .since = try std.fmt.allocPrint(a, "{{{s}}}", .{gone.items}) };
    }

    // A server says that. What it is told: a Table.
    fn hears(x: *Fronts, a: Allocator, name: []const u8, text: []const u8) ![]const u8 {
        const l = x.now() orelse return "{}";
        const at = clock();
        var alive: std.ArrayList([]const u8) = .empty;
        var release: []const u8 = "";
        const leads_ = try a.alloc([]const u8, l.groups.len);
        @memset(leads_, "");
        x.lock();
        defer x.unlock();
        const got = try x.heard.getOrPut(gpa, name);
        if (!got.found_existing) {
            got.key_ptr.* = try gpa.dupe(u8, name);
            got.value_ptr.* = .{ .at = at, .text = "" };
        }
        const h = got.value_ptr;
        h.at = at;
        if (!eql(u8, h.text, text)) {
            gpa.free(h.text);
            h.text = try gpa.dupe(u8, text);
        }
        for (x.heard.keys(), x.heard.values()) |who, y| {
            if (at - y.at > AWAY) continue;
            try alive.append(a, who);
            const r = try std.json.parseFromSliceLeaky(Report, a, y.text, .{});
            if (r.release.len > 0) release = r.release;
            for (r.has.map.keys()) |n| {
                const i = std.fmt.parseInt(usize, n, 10) catch continue;
                // (who leads the group that it still follows says that)
                if (l.pending()) |d| if (d.new == i and !std.mem.startsWith(u8, r.half.map.get(n) orelse "", "divided")) continue;
                if (i > 0 and i <= leads_.len) leads_[i - 1] = who;
            }
        }
        return std.fmt.allocPrint(a, "{f}", .{std.json.fmt(Table{ .alive = alive.items, .leads = leads_, .release = release }, .{})});
    }

    fn noted(w: *Work, a: Allocator) anyerror![]const u8 {
        return if (of(w).f.ledger) |l| l.all(a) else "[]";
    }

    // ---- what the servers ask each other

    fn asked(w: *Work, a: Allocator, q: clusters.Question, out: *clusters.About) anyerror!bool {
        const x = of(w);
        const l = x.now();
        out.split = if (l) |y| y.split else "?"; // (there will be one)
        out.groups = if (l) |y| @intCast(y.groups.len) else 0;
        out.base = if (l) |y| y.base() else 0;
        switch (q.op) {
            .about => {
                if (!out.leads or q.text.len == 0 or l == null) return false;
                var y = Asked{ .what = .text, .a = a };
                x.asks_(&y);
                out.text = y.text;
                return false;
            },
            .report => {
                if (x.leads()) out.text = try x.hears(a, q.name, q.text);
                return true;
            },
            .list => {
                out.leads = x.leads() and l != null;
                if (out.leads) out.text = try std.fmt.allocPrint(a, "{f}", .{std.json.fmt(l.?.*, .{})});
                return true;
            },
            .remove, .backups, .replace_after, .rest, .split, .balance, .move, .without => {
                if (!x.leads() or l == null) {
                    out.leads = false;
                    return true;
                }
                const s = try x.k.copies.?.servers(a);
                out.plan = s.plan;
                const leaves_ = for (l.?.servers) |y| {
                    if (eql(u8, y.address, q.name)) break y.leaving;
                } else false;
                if (leaves_ and q.op == .remove) return true;
                var y = Asked{ .what = switch (q.op) {
                    .remove => .remove,
                    .rest => .rest,
                    .replace_after => .replace_after,
                    .split => .split,
                    .balance => .balance,
                    .move => .move,
                    .without => .without,
                    else => .backups,
                }, .name = q.name, .was = q.text, .n = q.n, .a = a };
                x.asks_(&y);
                out.why = y.why;
                if (q.op == .move and y.why.len == 0) {
                    const m = try std.json.parseFromSliceLeaky(struct { change: ?copies.Moved = null }, a, q.text, .{ .ignore_unknown_fields = true });
                    if (m.change) |z| say("servers: {s}", .{z.what});
                }
                // (it is for the copies of the list too)
                if (q.op == .replace_after) try x.k.copies.?.ask(.replace_after, "", q.n);
                return true;
            },
            .divide => {
                if (!x.leads() or l == null) {
                    out.leads = false;
                    return true;
                }
                try x.divides(a, q, out);
                return true;
            },
            else => return false,
        }
    }

    // Has the servers divide group q.n, if its program can be.
    fn divides(x: *Fronts, a: Allocator, q: clusters.Question, out: *clusters.About) !void {
        const How = struct { goes: []const []const u8 = &.{}, stays: []const []const u8 = &.{}, only: []const u8 = "", change: ?copies.Moved = null, judged: ?struct { at: i64, group: u32, then: []const u8, back: bool } = null };
        const how = try std.json.parseFromSliceLeaky(How, a, q.text, .{ .ignore_unknown_fields = true });
        const l = x.now().?;
        const keys = x.f.keysNow();
        const now_ = files.now();
        const named: u8 = @intFromBool(keys.keys.len > 1);
        for ([_]bool{ true, false }) |check| {
            const half = try std.fmt.allocPrint(a, "{f}", .{std.json.fmt(.{ .of = q.n, .goes = how.goes, .stays = how.stays, .only = how.only, .named = named, .spreads = keys.spread != 0, .check = check, .at = @divFloor(now_, std.time.ns_per_ms), .when = @divFloor(now_, std.time.ns_per_s), .change = how.change, .judged = how.judged }, .{ .emit_strings_as_arrays = false })});
            var y = Asked{ .what = .divide, .was = half, .a = a };
            x.asks_(&y);
            out.why = y.why;
            if (y.why.len > 0) return;
            if (!check) break;
            const new: u32 = @intCast(l.groups.len + 1);
            const split = try (divide.Split{ .new = new, .goes = how.goes, .stays = how.stays, .only = how.only, .named = named }).text(a, "", 0);
            out.groups = new;
            const until = clock() + 10_000;
            while (true) : (pause(100)) {
                if (clock() > until) {
                    out.why = try std.fmt.allocPrint(a, "group {d} can't be reached", .{q.n});
                    return;
                }
                const to = x.leaderOf(q.n);
                if (to.len == 0) continue;
                const got = clusters.questionTo(&x.k.pool, a, to, @intCast(q.n), x.k.key, .{ .op = .divides, .text = split }) catch continue;
                if (!got.leads) continue;
                if (got.why.len > 0) {
                    out.why = try std.fmt.allocPrint(a, "group {d} can't be divided: {s}", .{ q.n, got.why });
                    // (--load says so then)
                    if (how.change != null) {
                        var z = Asked{ .what = .divide, .was = "null", .name = out.why, .a = a };
                        x.asks_(&z);
                    }
                    return;
                }
                out.text = got.text;
                break;
            }
        }
        say("servers: group {d} is to be divided: group {d} is to have half of it", .{ q.n, out.groups });
    }

    fn asks_(x: *Fronts, q: *Asked) void {
        x.lock();
        x.asks.append(gpa, q) catch @panic("no memory");
        x.think.signal(files.io);
        x.unlock();
        q.done.waitUncancelable(files.io);
    }

    // A connection for one of the groups here.
    fn connects(w: *Work, n: u16, fd: c.fd_t) void {
        const f = of(w).f;
        if (n == 0 or n > f.everyone().len) return;
        clusters.hand(f.groups[n - 1].peers, fd) catch {};
    }

    fn calls(w: *Work, l: *links.Link) void {
        const x = of(w);
        if (x.opened.load(.acquire)) Passer.serveBy(&x.inside, l);
    }

    fn page_(w: *Work, a: Allocator, r: *const web.Request) anyerror!?web.Answer {
        const x = of(w);
        return if (x.opened.load(.acquire)) try x.f.handler.answer(&x.f.handler, a, r) else null;
    }

    // ---- what this server says of itself, and does for the groups that it leads

    fn cares(x: *Fronts) void {
        const k = x.k;
        const cores: u32 = @intCast(@import("load.zig").coresHere());
        while (true) : (pause(if (x.now()) |l| if (l.pending() != null) 20 else EVERY else EVERY)) {
            var arena: std.heap.ArenaAllocator = .init(gpa);
            defer arena.deinit();
            const a = arena.allocator();
            const l = x.now() orelse continue;
            x.care(a, l, cores) catch {};
            if (x.backups) |n| {
                const to = k.leader();
                if (to.len == 0) continue;
                const got = clusters.questionTo(&k.pool, a, to, 0, k.key, .{ .op = .backups, .n = n }) catch continue;
                if (got.leads and got.why.len == 0) x.backups = null;
            }
        }
    }

    fn care(x: *Fronts, a: Allocator, l: *const List, cores: u32) !void {
        const k = x.k;
        var has: std.ArrayList(u8) = .empty;
        var keeps: std.ArrayList(u8) = .empty;
        var half: std.ArrayList(u8) = .empty;
        var release: []const u8 = ""; // of the last group, which goes over last
        const pending = l.pending();
        const last = l.groups.len - @intFromBool(pending != null);
        for (x.f.everyone()) |*g| {
            if (g.number > l.groups.len or !x.f.isHere(g)) continue;
            const is = clusters.questionTo(&k.pool, a, k.address, @intCast(g.number), k.key, .{ .op = .about, .text = l.split }) catch continue;
            if (!is.leads or !is.takes) continue;
            if (pending) |d| if (d.new == g.number) try half.print(a, "\"{d}\":\"divided {d}\"", .{ d.new, d.at });
            if (pending != null and pending.?.of == g.number and is.epoch < pending.?.new) {
                const d = pending.?;
                const to = l.groups[d.new - 1].copies;
                var there: std.ArrayList([]const u8) = .empty;
                var only: std.ArrayList([]const u8) = .empty;
                for (to, 0..) |s, i| for (is.shadows) |y| if (y.ready and eql(u8, y.address, s)) {
                    try there.append(a, s);
                    if (i > 1) try only.append(a, s); // (they run the program until then)
                };
                if (there.items.len > 0) try has.print(a, "{s}\"{d}\":{f}", .{ if (has.items.len > 0) "," else "", d.new, std.json.fmt(there.items, .{}) });
                if (only.items.len > 0) try keeps.print(a, "{s}\"{d}\":{f}", .{ if (keeps.items.len > 0) "," else "", d.new, std.json.fmt(only.items, .{}) });
                x.lock();
                const why = if (x.undivided.at == d.at) x.undivided.why else "";
                x.unlock();
                try half.print(a, "\"{d}\":{f}", .{ d.new, std.json.fmt(try std.fmt.allocPrint(a, "{s} {d} {s}", .{ if (why.len > 0) "undivided" else "level", d.at, why }), .{}) });
                const more = for (is.shadows) |y| {
                    if (!isIn(to, y.address)) break true;
                } else false;
                if (more) x.arranges(g, .{ .op = .shadows, .text = try std.mem.join(a, ",", to) }, 0) else if (d.going and why.len == 0) x.arranges(g, .{ .op = .divide, .text = try d.split().text(a, "", 0) }, d.at);
            } else if (is.shadows.len > 0 and (pending == null or pending.?.of != g.number)) x.arranges(g, .{ .op = .shadows }, 0);
            var by: std.ArrayList([]const u8) = .empty; // those that have it, this one first
            try by.append(a, k.address);
            for (is.plan.copies.map.keys(), is.plan.copies.map.values()) |name, y| {
                const at = copies.addressOf(name);
                if (y != .hears and !eql(u8, at, k.address)) try by.append(a, at);
            }
            if (g.number == last) release = x.f.releaseOf(a, g);
            try has.print(a, "{s}\"{d}\":{f}", .{ if (has.items.len > 0) "," else "", g.number, std.json.fmt(by.items, .{}) });
            var only: std.ArrayList([]const u8) = .empty;
            for (is.plan.keeps) |name| try only.append(a, copies.addressOf(name));
            if (only.items.len > 0) try keeps.print(a, "{s}\"{d}\":{f}", .{ if (keeps.items.len > 0) "," else "", g.number, std.json.fmt(only.items, .{}) });
            if (l.groups[g.number - 1].founded) x.arrange(g, is, by.items, l.groups[g.number - 1].copies);
        }
        const text = try std.fmt.allocPrint(a, "{{\"cores\":{d},\"run\":{d},\"release\":{f},\"has\":{{{s}}},\"keeps\":{{{s}}},\"half\":{{{s}}},\"changing\":{}}}", .{ cores, x.run_id, std.json.fmt(release, .{}), has.items, keeps.items, half.items, x.f.changing.load(.acquire) });
        const answer = if (x.leads()) try x.hears(a, k.address, text) else blk: {
            const to = k.leader();
            if (to.len == 0) return;
            break :blk (try clusters.questionTo(&k.pool, a, to, 0, k.key, .{ .op = .report, .name = k.address, .text = text })).text;
        };
        if (answer.len < 3) return;
        const had = x.tableNow();
        if (eql(u8, answer, try std.fmt.allocPrint(a, "{f}", .{std.json.fmt(had.*, .{})}))) return;
        var arena: std.heap.ArenaAllocator = .init(gpa); // (stays: servers come and go, and leads change, seldom)
        const t = try arena.allocator().create(Table);
        t.* = try std.json.parseFromSliceLeaky(Table, arena.allocator(), answer, .{ .allocate = .alloc_always });
        x.lock();
        defer x.unlock();
        x.table = t;
    }

    // A group that is led here is to have its copies at `to`, to be led by the first of these, and to run its program at the
    // second too. (One that it lacks joins by itself, once it is started there.)
    fn arrange(x: *Fronts, g: *Group, is: clusters.About, has: []const []const u8, to: []const []const u8) void {
        const own = x.k.address;
        const lacks = for (to) |s| {
            if (!isIn(has, s)) break true;
        } else false;
        var q: ?clusters.Question = null;
        const full = if (!eql(u8, to[0], own)) to[0] else if (to.len > 1) to[1] else "";
        if (!eql(u8, is.plan.full, full)) q = .{ .op = .full, .name = full } else if (!eql(u8, to[0], own) and isIn(has, to[0])) q = .{ .op = .lead, .name = to[0] } else if (!lacks) for (is.plan.servers) |s| {
            const at = copies.addressOf(s);
            if (!isIn(to, at) and !eql(u8, at, own)) q = .{ .op = .remove, .name = at };
        };
        if (q) |y| x.arranges(g, y, 0);
    }

    // Asks a group that is led here for that, one thing at a time. at: of the division that it is about.
    fn arranges(x: *Fronts, g: *Group, q: clusters.Question, at: i64) void {
        if (g.arranges.swap(true, .acq_rel)) return;
        const y = gpa.create(Arranging) catch return g.arranges.store(false, .release);
        y.* = .{ .x = x, .g = g, .at = at, .q = .{ .op = q.op, .name = gpa.dupe(u8, q.name) catch "", .text = gpa.dupe(u8, q.text) catch "" } };
        (std.Thread.spawn(.{ .stack_size = 1 << 20 }, Arranging.work, .{y}) catch return g.arranges.store(false, .release)).detach();
    }

    // (it may take a while until a copy has all)
    const Arranging = struct {
        x: *Fronts,
        g: *Group,
        at: i64,
        q: clusters.Question,

        fn work(y: *Arranging) void {
            var arena: std.heap.ArenaAllocator = .init(gpa);
            defer arena.deinit();
            const x = y.x;
            if (clusters.questionTo(&x.k.pool, arena.allocator(), x.k.address, @intCast(y.g.number), x.k.key, y.q)) |got| {
                if (y.q.op == .divide and got.leads and got.why.len > 0) {
                    x.lock();
                    defer x.unlock();
                    x.undivided = .{ .at = y.at, .why = std.mem.replaceOwned(u8, gpa, got.why, "\n", " ") catch "" };
                }
            } else |_| {}
            y.g.arranges.store(false, .release);
            gpa.free(y.q.name);
            gpa.free(y.q.text);
            gpa.destroy(y);
        }
    };

    /// The groups' processes here, as the list says: started by a thread of its own. (One that is to be here
    /// no more ends when the one that leads it says so.)
    pub fn starts(x: *Fronts) void {
        while (true) : (pause(if (x.now().?.pending() != null) 5 else 50)) {
            const l = x.now().?;
            if (x.opened.load(.acquire)) x.f.takesKeys(gpa, l.split) catch |e| return x.die(if (e == error.Failed) x.f.why else files.why(e));
            if (x.opened.load(.acquire)) x.f.follows(x.tableNow().release) catch |e| if (e != error.NotYet) say("the pages stay those of the version before: {s}", .{if (e == error.Failed) x.f.why else files.why(e)});
            x.f.learns(l) catch |e| return x.die(if (e == error.Failed) x.f.why else files.why(e));
            for (x.f.everyone()) |*g| {
                if (g.number > l.groups.len) continue; // (its division was called off)
                const p = l.groups[g.number - 1];
                if (!isIn(p.copies, x.k.address) or x.f.hasChild(g)) continue;
                x.start(l, g, p) catch |e| return x.die(if (e == error.Failed) x.f.why else files.why(e));
            }
        }
    }

    fn start(x: *Fronts, l: *const List, g: *Group, p: Place) !void {
        var arena: std.heap.ArenaAllocator = .init(gpa);
        defer arena.deinit();
        const a = arena.allocator();
        var all: std.ArrayList([]const u8) = .empty;
        for (l.servers) |s| try all.append(a, s.address);
        var more: std.ArrayList([]const u8) = .empty;
        try more.appendSlice(a, &.{
            try std.fmt.allocPrint(a, "--%peers={s}", .{g.peers}),
            try std.fmt.allocPrint(a, "--join={s}", .{try std.mem.join(a, ",", all.items)}),
            try std.fmt.allocPrint(a, "--address={s}", .{x.k.address}),
            try std.fmt.allocPrint(a, "--cluster={s}", .{x.k.file.path}),
        });
        const is_new = if (l.pending()) |d| d.new == g.number else false;
        if (is_new) try more.append(a, try std.fmt.allocPrint(a, "--%half={d}", .{l.pending().?.of})) else if (!p.founded and eql(u8, p.copies[0], x.k.address)) try more.append(a, "--%founds");
        const epoch = epochOf(l.divisions, g.number);
        if (epoch > 0) try more.append(a, try std.fmt.allocPrint(a, "--%epoch={d}", .{epoch}));
        try more.append(a, try std.fmt.allocPrint(a, "--%split={s}", .{l.split}));
        try x.f.startGroup(a, g, l.rootOf(g.number), l.base(), more.items, x.pass);
        if (!x.f.begun) {
            // (the first alone, which may compile the program: the others find it done)
            x.f.waitUp(g);
            x.f.begun = true;
        }
    }

    /// Has all servers split the events so from now on: with more keys than until now.
    pub fn splits(x: *Fronts, was: []const u8, split: []const u8) !void {
        const until = clock() + 60_000;
        while (clock() < until) : (pause(100)) {
            const to = x.k.leader();
            if (to.len == 0) continue;
            var arena: std.heap.ArenaAllocator = .init(gpa);
            defer arena.deinit();
            const got = clusters.questionTo(&x.k.pool, arena.allocator(), to, 0, x.k.key, .{ .op = .split, .name = split, .text = was }) catch continue;
            if (!got.leads) continue;
            if (got.why.len > 0) {
                x.f.why = try gpa.dupe(u8, got.why);
                return error.Failed;
            }
            while (!eql(u8, x.now().?.split, split)) pause(10);
            return;
        }
        x.f.why = "no server leads the others, to add a key to how the events are split";
        return error.Failed;
    }

    /// Where a group is asked to change its release, the n-th time.
    pub fn changesAt(x: *Fronts, group: u32, n: usize) ?[]const u8 {
        return x.other(group, n);
    }

    /// The server that leads a group, "" if none does.
    pub fn leaderOf(x: *Fronts, group: u32) []const u8 {
        const t = x.tableNow();
        return if (group <= t.leads.len) t.leads[group - 1] else "";
    }

    /// Those that aren't there.
    pub fn away(x: *Fronts, a: Allocator) ![]const []const u8 {
        const t = x.tableNow();
        var out: std.ArrayList([]const u8) = .empty;
        for (x.now().?.servers) |s| if (!isIn(t.alive, s.address)) try out.append(a, s.address);
        return out.items;
    }

    /// Can each group be reached by now?
    pub fn reaches(x: *Fronts) bool {
        const l = x.now().?;
        const t = x.tableNow();
        const new = if (l.pending()) |d| d.new else 0;
        for (x.f.everyone()[0..@min(l.groups.len, x.f.everyone().len)], l.groups[0..@min(l.groups.len, x.f.everyone().len)], 0..) |*g, p, i| {
            if (g.number == new) continue;
            const led = i < t.leads.len and t.leads[i].len > 0;
            if (!led or isIn(p.copies, x.k.address) and !x.f.isHere(g) and p.founded == false) return false;
        }
        return true;
    }

    // ---- requests

    // The server to ask for a group that isn't here, the n-th time: the one that leads it, or another that has it.
    // Of group 0: the one that leads the servers.
    fn other(x: *Fronts, group: u32, n: usize) ?[]const u8 {
        if (group == 0) {
            const to = x.k.leader();
            return if (to.len > 0) to else null;
        }
        const t = x.tableNow();
        const l = x.now().?;
        const all = l.groups[group - 1].copies;
        const led = if (group <= t.leads.len) t.leads[group - 1] else "";
        if (led.len > 0 and !eql(u8, led, x.k.address) and n % 3 != 2) return led;
        for (0..all.len) |i| {
            const at = all[(n + i) % all.len];
            if (!eql(u8, at, x.k.address) and (isIn(t.alive, at) or n > 10)) return at;
        }
        return null;
    }

    pub fn target(x: *Fronts, group: u32, n: usize) ?*h2.Target {
        const to = x.other(group, n) orelse return null;
        var b: [300]u8 = undefined;
        const name = std.fmt.bufPrint(&b, "{d} {s}", .{ group, to }) catch return null;
        x.lock();
        defer x.unlock();
        if (x.fars.get(name)) |f| return &f.target;
        const f = gpa.create(Far) catch return null;
        const own = gpa.dupe(u8, name) catch return null;
        f.* = .{ .x = x, .group = @intCast(group), .target = .{ .address = own[std.mem.indexOfScalar(u8, own, ' ').? + 1 ..], .handler = &x.f.far, .dials = dials } };
        x.fars.put(gpa, own, f) catch return null;
        return &f.target;
    }

    fn dials(t: *h2.Target) ?c.fd_t {
        const f: *Far = @alignCast(@fieldParentPtr("target", t));
        return Passer.reach(t.address, f.x.k.key, .front, f.group);
    }

    /// Has a group on another server answer. null: it can't be reached.
    pub fn page(x: *Fronts, a: Allocator, r: *const web.Request, group: u32) !?web.Answer {
        const until = clock() + HOLDING;
        const text = try std.fmt.allocPrint(a, "{f}", .{std.json.fmt(.{ .method = r.method, .path = r.path, .query = r.query, .headers = r.headers }, .{})});
        const asks = eql(u8, r.method, "GET") or eql(u8, r.method, "HEAD") or std.mem.startsWith(u8, r.path, groups.INSIDE);
        var n: usize = 0;
        while (clock() < until) : (n += 1) {
            if (n > 0) pause(10);
            const to = x.other(group, n) orelse continue;
            var taken = false;
            const got = x.k.pool.ask(a, to, @intCast(group), x.k.key, .page, &.{ text, r.body }, 2, &taken) catch |e| {
                if (e == error.OutOfMemory) return e;
                if (taken and !asks) return try Cluster.unavailable(a, "the server that led the group has gone: it may have taken this, or not");
                continue;
            };
            const h = try std.json.parseFromSliceLeaky(clusters.Head, a, got[0], .{});
            if (h.status != 0) return .{ .status = h.status, .headers = h.headers, .body = got[1] };
        }
        return null;
    }
};

/// Is a server that is started without --independent-by, and has no events yet, to join others whose events are
/// in groups? Or was it one of those?
pub fn joins(a: Allocator, o: clusters.Options, program: []const u8, journal: []const u8) !bool {
    if (journal.len == 0) return false;
    if (files.exists(try std.fmt.allocPrint(a, "{s}.servers.copies/log", .{journal}))) return true;
    if (files.exists(try std.fmt.allocPrint(a, "{s}.copies/log", .{journal}))) return false;
    var why: []const u8 = "";
    const f = clusters.File.read(a, try clusters.fileOf(a, o, program), &why) catch return false; // (it is said later)
    const key = f.key orelse return false;
    const given = if (o.join.len > 0) clusters.addresses(a, o.join) catch return false else f.join;
    const own = if (o.address.len > 0) o.address else clusters.ownOf(given) orelse return false;
    // (one that has no copy knows more of them: those given may be away)
    const known = clusters.addresses(a, files.read(a, try std.fmt.allocPrint(a, "{s}.copies/others", .{journal})) catch "") catch &.{};
    const at = try std.mem.concat(a, []const u8, &.{ given, known });
    var pool = clusters.Pool{};
    var n: usize = 0;
    while (true) : (n += 1) {
        var others = false;
        for (at) |s| {
            if (eql(u8, s, own)) continue;
            others = true;
            const x = clusters.questionTo(&pool, a, s, 0, key, .{ .op = .about }) catch |e| {
                if (e == error.OtherSecret) return false;
                continue;
            };
            return x.split.len > 0;
        }
        if (!others) return false;
        if (n == 10) say("servers: waiting for one of {s}", .{try std.mem.join(a, ", ", at)});
        pause(200);
    }
}
