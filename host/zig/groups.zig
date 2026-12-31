//! The program run once for each group of keys (--independent-by=FIELD --groups=N; EXTENSIONS.md,
//! "Groups"; design/load.md).
//!
//! Each group is a server of its own, a `raisin serve` that this one starts, with a journal of its
//! own. It gets the events whose FIELD hashes to it. This process finds the group of each request
//! (keys.zig) and passes it on. A page it makes itself (pages.zig): the relations that it lists are
//! those of all groups, and a component is asked of the group of the key that it is given.
//!
//! A group is told which one it is (--%group), so that the keys that it gives are no other's:
//! K, K + N, K + 2N, ...
//!
//! A request that names only the --related-by field goes to every group that has the data of its
//! value, and is answered once all have, with the first one's answer. Those groups are given such
//! requests in one order: they are begun in it on one connection to each, and a group hears of
//! requests in the order in which they were begun (h2.zig's ordered).
const std = @import("std");
const files = @import("files.zig");
const web = @import("web.zig");
const h2 = @import("h2.zig");
const proto = @import("proto.zig");
const pages = @import("pages.zig");
const engines = @import("engine.zig");
const native = engines.native;
const abouts = @import("about.zig");
const auth = @import("auth.zig");
const keys_ = @import("keys.zig");
const Keys = keys_.Keys;
const grpc = @import("grpc.zig");
const serve = @import("serve.zig");
const fronts = @import("fronts.zig");
const Fronts = fronts.Fronts;
const divide = @import("divide.zig");
const command = @import("command.zig");
const live = @import("live.zig");
const asks = @import("readers.zig").asks;
const writeSynced = @import("cluster.zig").writeSynced;
const unavailable = @import("cluster.zig").Cluster.unavailable;
const after = @import("plain.zig").after;
const c = std.c;

const Allocator = std.mem.Allocator;
const Value = std.json.Value;
const gpa = std.heap.c_allocator;
const load = @import("load.zig");
const Room = @import("room.zig").Room;
const Keeper = @import("balance.zig").Keeper;
const eql = std.mem.eql;
const starts = std.mem.startsWith;

/// Which group a server is, and which keys it gives: --%group=NUMBER:K/N. (The new half of a group that was divided gives those that that one would,
/// but for the half that a key's hash says.)
pub const GROUP = "--%group=";
/// The paths at which a group answers the server in front, and no one else.
pub const INSIDE = "/%group/";
pub const RAN = "raisin-release"; // (a header) the release that what is asked there is of
/// What a group says of the services that it has, to that server.
pub const SERVES = "raisin: %serves ";

/// More than one machine can run, and few enough to name in a list.
const MOST = 1000;
/// About what a group takes under load, in MB: the exchange's (examples/exchange).
const MEMORY = 700;
/// How long a server that stops still takes what comes, in ms: clients take a moment to hear of it.
const LEAVING = 200;
/// How long a request waits for a group that is on its way between servers, in ms.
const HOLDING = 2000;
/// ... for the servers' list to say that the group was divided, as the group said.
const DIVIDING = 20_000;
/// ... until those that were sent to a group that was divided are answered, before others are, that several groups take.
const ANSWERING = 5000;

const Said = struct {
    split: []const u8 = "",
    related: []const u8 = "",
    spread: []const u8 = "",
    groups: ?u32 = null, // null: not said; 0: auto
};

const OPTIONS = [_][]const u8{ "--independent-by", "--related-by", "--spread", "--groups" };

/// Do the arguments say that the events are split?
pub fn wanted(args: []const [:0]const u8) bool {
    for (args) |x| for (OPTIONS) |o| if (starts(u8, x, o) and (x.len == o.len or x[o.len] == '=')) return true;
    return false;
}

/// Do other servers say so, or this one's journal?
pub fn joins(a: Allocator, args: []const [:0]const u8) !bool {
    var o = serve.Options{};
    _ = try serve.siteOf(a, &o);
    for (args) |x| if (!native and !starts(u8, x, "--")) {
        o.program = x;
    } else if (!(o.take(a, x) catch false)) return false;
    if (o.program.len == 0 or o.group.len > 0 or o.alone or o.play or o.upgrade != .no or o.rollback.len > 0 or o.backup.items.len > 0) return false;
    if (o.among.servers or o.among.load or o.among.divide.len > 0 or o.among.balances != null or o.among.remove.len > 0 or o.among.failover != null) return false;
    return @import("fronts.zig").joins(a, o.among, try serve.where(a, &o), try serve.journalOf(a, &o));
}

const full = @import("room.zig").fullAt;

fn say(comptime f: []const u8, args: anytype) void {
    std.debug.print("raisin: " ++ f ++ "\n", args);
}

fn with(a: Allocator, x: []const u8, y: []const u8) ![]const u8 {
    return std.mem.concat(a, u8, &.{ x, y });
}

/// The server in front. The exit status.
pub fn run(a: Allocator, args: []const [:0]const u8) !i32 {
    var o = serve.Options{};
    var x = Said{};
    var pass: std.ArrayList([]const u8) = .empty; // what each group is given
    const site = try serve.siteOf(a, &o);
    for (args, 0..) |arg, i| {
        if (!native and !starts(u8, arg, "--")) {
            if (i + 1 < args.len) return wrong("want one program", .{});
            o.program = arg;
            break;
        }
        const name = arg[0 .. std.mem.indexOfScalar(u8, arg, '=') orelse arg.len];
        if (after(arg, "--independent-by=")) |v| {
            x.split = v;
        } else if (after(arg, "--related-by=")) |v| {
            x.related = v;
        } else if (after(arg, "--spread=")) |v| {
            x.spread = v;
        } else if (after(arg, "--groups=")) |v| {
            x.groups = if (eql(u8, v, "auto")) 0 else std.fmt.parseInt(u32, v, 10) catch MOST + 1;
            if (x.groups.? > MOST or x.groups.? == 0 and !eql(u8, v, "auto")) return wrong("--groups=N: want a number, 1 to {d}, or auto", .{MOST});
        } else {
            for ([_][]const u8{ "--rollback", "--upgrade", "--backup", "--restore", "--until" }) |y| if (eql(u8, name, y)) return wrong("{s} is given without --independent-by and the like: the server knows them", .{y});
            if (starts(u8, arg, "--%") or !try o.take(a, arg)) return wrong("unknown option {s}", .{arg});
            for ([_][]const u8{ "--addr", "--grpc", "--journal", "--secret", "--join", "--address", "--cluster", "--backups", "--replace-after", "--balance" }) |y| {
                if (eql(u8, name, y)) break;
            } else try pass.append(a, arg);
        }
    }
    if (o.program.len == 0) return wrong("want one program", .{});
    if (x.split.len == 0 and wanted(args)) return wrong("--related-by, --spread and --groups need --independent-by=FIELD", .{}); // (else other servers know it)
    if (x.spread.len > 0 and x.related.len == 0) return wrong("--spread=N needs --related-by=FIELD", .{});
    const checks = after(x.split, "check:");
    var split: std.ArrayList(u8) = .empty;
    try split.appendSlice(a, checks orelse x.split);
    if (x.related.len > 0) try split.print(a, ",related={s}", .{x.related});
    if (x.spread.len > 0) {
        var it = std.mem.splitScalar(u8, x.spread, ',');
        while (it.next()) |s| try split.print(a, ",spread={s}", .{s});
    }
    const f = try gpa.create(Front);
    f.* = .{ .a = a, .o = o, .site = site };
    return f.run(if (split.items.len > 0) try keys_.textOf(a, split.items) else "", x.groups, pass.items, checks != null) catch |e| {
        if (e != error.Failed) return e;
        say("{s}", .{std.mem.trimEnd(u8, f.why, "\n")});
        f.end(.KILL);
        return 1;
    };
}

fn wrong(comptime f: []const u8, args: anytype) i32 {
    say(f, args);
    return 2;
}

/// How many groups take the most events together on this machine. One takes its events one after
/// another, so it keeps about one core busy: with fewer groups some cores have nothing to do, and
/// with more they only take turns (measured with the exchange, on 1 to 3 cores).
fn best(a: Allocator) u32 {
    var n: u64 = std.Thread.getCpuCount() catch 1;
    // (what a container may use)
    if (files.system(a, "/sys/fs/cgroup/cpu.max")) |text| {
        var words = std.mem.tokenizeAny(u8, text, " \n");
        const some = std.fmt.parseInt(u64, words.next() orelse "", 10) catch 0;
        const of = std.fmt.parseInt(u64, words.next() orelse "", 10) catch 0;
        if (some > 0 and of > 0) n = @min(n, @max(1, std.math.divCeil(u64, some, of) catch 1));
    } else |_| {}
    const free = load.memory(a).free;
    if (free > 0) n = @min(n, free / MEMORY);
    return @intCast(std.math.clamp(n, 1, MOST));
}

/// One of the groups. (0, which isn't one, stands for the server that leads the others: fronts.zig)
pub const Group = struct {
    f: *Front,
    number: u32, // from 1
    near: web.Near, // for pages
    grpc: h2.Target,
    grpc_path: []const u8,
    peers: []const u8 = "", // where it is handed other servers' connections
    arranges: std.atomic.Value(bool) = .init(false), // (fronts.zig)
    child: ?std.process.Child = null,
    waits: usize = 0, // for how many addresses to be said
    up: bool = false,
    over: bool = false,

    // (by a thread of its own) What it says on standard error is this server's to say.
    fn hears(g: *Group) void {
        const f = g.f;
        const from = g.child.?.stderr.?.handle;
        var have: std.ArrayList(u8) = .empty;
        while (true) {
            have.ensureUnusedCapacity(gpa, 1 << 16) catch break;
            const n = c.read(from, have.unusedCapacitySlice().ptr, have.unusedCapacitySlice().len);
            if (n < 0 and c.errno(n) == .INTR) continue;
            if (n > 0) have.items.len += @intCast(n);
            var at: usize = 0;
            while (std.mem.indexOfScalarPos(u8, have.items, at, '\n')) |end| : (at = end + 1) g.line(have.items[at..end]);
            if (n <= 0 and at < have.items.len) g.line(have.items[at..]);
            if (n <= 0) break;
            std.mem.copyForwards(u8, have.items, have.items[at..]);
            have.shrinkRetainingCapacity(have.items.len - at);
        }
        const how: ?std.process.Child.Term = g.child.?.wait(files.io) catch null;
        // (another server has it instead, or it is started here again)
        const moved = f.among != null and how != null and how.? == .exited and how.?.exited == 0;
        if (moved and !f.stopping) {
            var arena: std.heap.ArenaAllocator = .init(gpa);
            defer arena.deinit();
            const a = arena.allocator();
            if (std.fmt.allocPrint(a, "{s}.group{d}", .{ f.journal, g.number })) |journal| {
                // (it was removed from those that have a copy, if its log is gone)
                if (!files.exists(with(a, journal, ".copies/log") catch return)) _ = @import("cluster.zig").aside(a, journal) catch |e| std.debug.print("raisin: {s}: {s}\n", .{ journal, files.why(e) });
            } else |_| {}
        }
        f.lock();
        if (moved) {
            g.child = null;
            g.up = false;
        } else g.over = true;
        f.change.broadcast(files.io);
        const alone = !f.stopping and !moved;
        f.unlock();
        if (alone) f.notes('g');
    }

    fn line(g: *Group, text: []const u8) void {
        const f = g.f;
        if (starts(u8, text, "raisin: grpc://") or starts(u8, text, "raisin: unix:")) {
            f.lock();
            defer f.unlock();
            g.waits -|= 1;
            g.up = g.waits == 0;
            f.change.broadcast(files.io);
        } else if (after(text, SERVES)) |names| {
            f.lock();
            defer f.unlock();
            if (f.serves.len == 0) f.serves = gpa.dupe(u8, names) catch "";
        } else if (after(text, load.TELLS)) |x| {
            if (f.ledger) |l| l.heard(g.number, x);
        } else std.debug.print("group {d}: {s}\n", .{ g.number, text });
    }

    fn dials(t: *h2.Target) ?c.fd_t {
        const g: *Group = @alignCast(@fieldParentPtr("grpc", t));
        return web.reach(g.grpc_path);
    }
};

/// Which groups there are, and what each has: `base` of them by the hash of a key, and for each that was divided since another one,
/// with half of what it had (divide.zig). It doesn't change: when a group is divided, there is another.
const Layout = struct {
    base: u32,
    done: []const fronts.Division = &.{},

    // How many take requests: the first ones.
    fn live(l: *const Layout) u32 {
        return l.base + @as(u32, @intCast(l.done.len));
    }

    // (groups are counted from 0 here, but in `done`)
    fn epoch(l: *const Layout, g: u32) u32 {
        return fronts.epochOf(l.done, g + 1);
    }

    /// The group that has what has the value v of key i, and r of the related key.
    fn one(l: *const Layout, k: *const Keys, i: usize, v: []const u8, r: []const u8) u32 {
        var g = k.group(i, v, r, l.base);
        for (l.done) |*d| if (d.of == g + 1 and d.split().half(i, k.keys[i].field, v, r)) {
            g = d.new - 1;
        };
        return g;
    }

    /// Those that have data of the related key's value r, or, if that is null, all.
    fn some(l: *const Layout, a: Allocator, k: *const Keys, r: ?[]const u8) ![]u32 {
        const of: Keys.Some = if (r) |x| k.withData(x, l.base) else .{ .n = l.base, .count = l.base };
        var out: std.ArrayList(u32) = .empty;
        for (0..of.count) |i| try out.append(a, of.at(@intCast(i)));
        try l.halves(a, &out, r, 0);
        return out.items;
    }

    // Adds those that got half of what one of these had, by divisions after `since`.
    fn halves(l: *const Layout, a: Allocator, to: *std.ArrayList(u32), r: ?[]const u8, since: u32) !void {
        for (l.done) |d| {
            if (d.new <= since or r != null and d.only.len > 0 and !eql(u8, d.only, r.?)) continue;
            for (to.items) |g| if (g + 1 == d.of) {
                try to.append(a, d.new - 1);
                break;
            };
        }
    }
};

/// What says which groups a request is for.
const Route = struct {
    kind: enum { one, related, every },
    of: usize = 0, // which key, of one
    v: []const u8 = "", // ... and its value
    r: []const u8 = "", // the related key's

    fn to(x: *const Route, a: Allocator, l: *const Layout, k: *const Keys) ![]u32 {
        if (x.kind != .one) return l.some(a, k, x.related());
        const out = try a.alloc(u32, 1);
        out[0] = l.one(k, x.of, x.v, x.r);
        return out;
    }

    fn related(x: *const Route) ?[]const u8 {
        return if (x.kind == .related) x.r else null;
    }
};

/// A client's request, that groups answer.
const Passing = struct {
    f: *Front,
    s: *h2.Stream, // held: the client's
    path: []const u8,
    data: []const u8,
    streaming: bool,
    route: Route, // (gpa's)
    to: []const u32, // the groups that it was for when it came (gpa's)
    n: u64, // more than that of those before it that several groups take
    began: i64, // when it came, in ns; 0: another server's client waits for it
    parts: std.ArrayList(*Part) = .empty, // (with f.mutex)
    // with f.mutex:
    left: usize, // the parts that aren't over
    waits: usize, // ... that weren't taken
    gone: bool = false, // the client is
    ended: bool = false, // it has its answer
    failure: ?h2.Status = null, // the first (its text is gpa's)
    reply: ?[]const u8 = null, // the first group's

    // (as others that several groups take: these take them in one order)
    fn ordered(x: *const Passing) bool {
        return x.route.kind == .related and !x.streaming;
    }
};

const Part = struct {
    x: *Passing,
    g: *Group,
    first: bool,
    tries: usize = 0,
    until: i64 = 0, // it isn't tried any more
    epoch: ?u32 = null, // what was known of the group's divisions when this was sent
    counted: bool = false, // is it one of f.unanswered? (with f.mutex)
    taken: bool = false,
    far: ?*h2.Stream = null, // held
};

/// What the page that a thread makes was given of each group.
const Page = struct {
    arena: std.heap.ArenaAllocator = .init(gpa),
    has: []?State, // by group
    layout: *const Layout = undefined,
    next: ?*Group = null, // the one that its next component is asked of
    stale: bool = false, // was a group divided meanwhile?
    moved: bool = false, // did a group go on since it was asked first?
    gone: ?*Group = null, // it can't be reached
};

/// A part of what a group has, all of it at one moment.
const State = struct {
    at: []const u8,
    members: std.StringArrayHashMapUnmanaged([]const u8) = .empty, // of relations, as source
    said: std.StringArrayHashMapUnmanaged([]const u8) = .empty, // for a component that was asked
};

/// The threads that make pages of what all groups have, for one way to split the events. (When keys are
/// added, others take their place.)
const Views = struct {
    f: *Front,
    keys: *const Keys,
    pool: pages.Pool = undefined,
    pages: []Page = &.{}, // by thread
    conf: []const u8 = "", // what those are started with
};

pub const Front = struct {
    a: Allocator, // for as long as it runs
    o: serve.Options,
    site: ?*const @import("site.zig").Site, // a native server's
    why: []const u8 = "", // of error.Failed
    handler: web.Handler = .{ .answer = answerWeb },
    client: h2.Handler = .{ .event = clientEvent },
    far: h2.Handler = .{ .event = farEvent },
    among: ?*Fronts = null, // of several servers
    said: struct { groups: u32 = 0, keys: ?*const Keys = null } = .{}, // what it was started with
    begun: bool = false, // did a group start here?
    leader: Group = undefined, // (group 0)
    keys: *const Keys = undefined, // (others, once some are added)
    methods: []const proto.Method = &.{},
    groups: []Group = &.{}, // (with room for those that divided ones get)
    count: std.atomic.Value(u32) = .init(0), // how many of these there are
    layout: *const Layout = undefined, // (others, once some are divided)
    staled: std.ArrayList(*Part) = .empty, // those that a group didn't take, as it was divided: they wait for that layout (with mutex)
    unanswered: usize = 0, // the parts of requests that several groups take that are on their way (with mutex)
    ordered: u64 = 0, // how many of these there were (with relating)
    dir: []const u8 = "", // where the groups' sockets are
    signer: auth.Signer = undefined,
    health: grpc.Health = .{},
    views: *Views = undefined,
    release: []const u8 = "", // the last group's, when these were made
    tried: i64 = 0, // when they were to be made last
    switcher: live.Server = .{ .begin = undefined, .waits = undefined, .pause = undefined, .stop = undefined, .again = undefined, .passes = passes },
    switches: ?*live.Listener = null,
    changing: std.atomic.Value(bool) = .init(false),
    busy: std.atomic.Value(usize) = .init(0), // requests with one answer that are being passed on

    mutex: std.Io.Mutex = .init,
    change: std.Io.Condition = .init,
    stopping: bool = false,
    serves: []const u8 = "", // the services that the program has
    secret: []const u8 = "",
    journal: []const u8 = "",
    web: bool = false, // is there an --addr, and a --grpc?
    calls: bool = false,
    ledger: ?*load.Ledger = null, // null: nothing is kept
    room: ?*Room = null, // of several servers
    keeper: Keeper = undefined,
    relating: std.Io.Mutex = .init, // held while groups are given a request that several take

    fn lock(f: *Front) void {
        f.mutex.lockUncancelable(files.io);
    }

    fn unlock(f: *Front) void {
        f.mutex.unlock(files.io);
    }

    /// The groups, also one that is only on its way to be one.
    pub fn everyone(f: *const Front) []Group {
        return f.groups[0..f.count.load(.acquire)];
    }

    fn layoutNow(f: *const Front) *const Layout {
        return @atomicLoad(*const Layout, &f.layout, .acquire);
    }

    /// Those that take requests.
    fn live_(f: *const Front) []Group {
        return f.groups[0..f.layoutNow().live()];
    }

    // The one that goes over to another release last.
    fn latest(f: *const Front) *Group {
        const some = f.live_();
        return &some[some.len - 1];
    }

    fn grows(f: *Front, n: usize) !void {
        const a = f.a;
        for (f.everyone().len..@max(n, f.everyone().len)) |i| {
            const k = i + 1;
            const path = try std.fmt.allocPrint(a, "{s}/{d}.grpc", .{ f.dir, k });
            f.groups[i] = .{ .f = f, .number = @intCast(k), .grpc_path = path, .grpc = .{ .address = path, .handler = &f.far, .dials = Group.dials }, .near = .{ .path = try std.fmt.allocPrint(a, "{s}/{d}.web", .{ f.dir, k }) }, .peers = if (f.among != null) try std.fmt.allocPrint(a, "{s}/{d}.peers", .{ f.dir, k }) else "" };
            f.count.store(@intCast(k), .release);
        }
    }

    /// (by one thread, again and again) What the servers' list says of the groups: from here on requests go by that.
    pub fn learns(f: *Front, l: *const fronts.List) !void {
        try f.grows(l.groups.len);
        const done = l.divisions[0 .. l.divisions.len - @intFromBool(l.pending() != null)];
        if (done.len > f.layoutNow().done.len) {
            const x = try f.a.create(Layout);
            x.* = .{ .base = l.base(), .done = done };
            // (what several groups take is held for a moment, until the divided group has said of all that it was sent whether it took it: then
            // its halves get the rest in the same order)
            f.relating.lockUncancelable(files.io);
            defer f.relating.unlock(files.io);
            const until = h2.clock() + ANSWERING;
            while (h2.clock() < until) : (pause(1)) {
                f.lock();
                const n = f.unanswered;
                f.unlock();
                if (n == 0) break;
            }
            f.lock();
            @atomicStore(*const Layout, &f.layout, x, .release);
            f.change.broadcast(files.io);
            f.unlock();
            try f.resends();
        }
        f.lock();
        const waits = f.staled.items.len > 0;
        f.unlock();
        if (!waits) return;
        f.relating.lockUncancelable(files.io);
        defer f.relating.unlock(files.io);
        try f.resends();
    }

    // (with relating) Those that a group didn't take go to its halves, once it is known which these are.
    fn resends(f: *Front) !void {
        const l = f.layoutNow();
        var now: std.ArrayList(*Part) = .empty;
        defer now.deinit(gpa);
        var late: std.ArrayList(*Part) = .empty;
        defer late.deinit(gpa);
        f.lock();
        var n: usize = 0;
        for (f.staled.items) |p| {
            if (p.x.gone or l.epoch(p.g.number - 1) > p.epoch.?) {
                try now.append(gpa, p);
            } else if (h2.clock() > p.until) {
                try late.append(gpa, p);
            } else {
                f.staled.items[n] = p;
                n += 1;
            }
        }
        f.staled.shrinkRetainingCapacity(n);
        f.unlock();
        for (late.items) |p| f.over(p, .{ .code = .UNAVAILABLE, .message = "the group is being divided" });
        std.mem.sort(*Part, now.items, {}, struct {
            fn before(_: void, p: *Part, q: *Part) bool {
                return p.x.n < q.x.n;
            }
        }.before);
        for (now.items) |p| {
            const x = p.x;
            f.lock();
            const gone = x.gone;
            f.unlock();
            if (gone) {
                f.over(p, .{ .code = .UNAVAILABLE, .message = "" });
                continue;
            }
            var to: std.ArrayList(u32) = .empty;
            defer to.deinit(gpa);
            if (x.route.kind == .one) try to.append(gpa, l.one(f.keysNow(), x.route.of, x.route.v, x.route.r)) else {
                try to.append(gpa, p.g.number - 1);
                try l.halves(gpa, &to, x.route.related(), p.epoch.?);
            }
            var some: std.ArrayList(*Part) = .empty;
            defer some.deinit(gpa);
            try some.append(gpa, p);
            // (the server that leads says in which order several groups take it: see passOn)
            if (x.ordered() and to.items.len > 1 and f.among != null and !f.among.?.leads()) {
                p.g = &f.leader;
                p.epoch = null;
            } else for (to.items, 0..) |g, i| {
                const q = if (i == 0) p else try gpa.create(Part);
                if (i > 0) {
                    q.* = .{ .x = x, .g = undefined, .first = false };
                    try some.append(gpa, q);
                }
                q.g = &f.groups[g];
                q.epoch = l.epoch(g);
            }
            f.lock();
            for (some.items, 0..) |q, i| {
                q.tries = 0;
                q.until = h2.clock() + HOLDING;
                f.counts(q);
                if (i == 0) continue;
                try x.parts.append(gpa, q);
                x.left += 1;
                x.waits += 1;
            }
            f.unlock();
            for (some.items) |q| f.calls_(q);
        }
    }

    // (with mutex)
    fn counts(f: *Front, p: *Part) void {
        if (!p.x.ordered() or p.g.number == 0) return;
        p.counted = true;
        f.unanswered += 1;
    }

    fn uncounts(f: *Front, p: *Part) void {
        if (p.counted) f.unanswered -= 1;
        p.counted = false;
    }

    // Waits until the groups are others than l has: whether they are.
    fn newer(f: *Front, l: *const Layout, until: i64) bool {
        while (f.layoutNow() == l) {
            if (h2.clock() > until or f.stopped()) return false;
            pause(2);
        }
        return true;
    }

    fn failed(f: *Front, comptime t: []const u8, args: anytype) error{ Failed, OutOfMemory } {
        f.why = try std.fmt.allocPrint(f.a, t, args);
        return error.Failed;
    }

    // ---- its start

    /// n: null: not said, 0: auto.
    fn run(f: *Front, want: []const u8, n_said: ?u32, pass: []const []const u8, checks: bool) !i32 {
        const a = f.a;
        const o = &f.o;
        const descriptor = for (o.compiler.items) |x| {
            if (after(x, "--descriptor_set=")) |d| break d;
        } else "";
        if (descriptor.len > 0) {
            const set = (if (f.site) |x| x.read(descriptor) orelse error.FileNotFound else files.read(a, descriptor)) catch |e| return f.failed("{s}: {s}", .{ descriptor, files.why(e) });
            f.methods = (proto.Pool.init(a, set) catch return f.failed("{s}: not a descriptor set", .{descriptor})).methods;
        }
        var keys: *const Keys = if (want.len > 0) try .of(a, want, f.methods, &f.why) else undefined;
        var n: u32 = n_said orelse 0;
        const several = !o.alone and !o.play and try @import("cluster.zig").several(a, o.among, try serve.where(a, o), &f.why);
        const given = o.journal.len > 0;
        const journal = try serve.journalOf(a, o);
        if (several and journal.len == 0) return f.failed("several servers need a journal", .{});
        if (several) if (try full(a, journal)) |why| return f.failed("{s}", .{why});
        if (several and o.secret.len > 0) return f.failed("--secret isn't for several servers: the secret is in their {s}", .{@import("cluster.zig").FILE});
        if (checks) return f.check(keys, if (n == 0) 8 else n, journal);
        var was: ?*const Keys = null;
        if (journal.len > 0) {
            if (try f.noted(journal)) |is| {
                if (several and want.len == 0 and !files.exists(try with(a, journal, ".servers.copies/log"))) return f.failed("the events of {s} are in groups: give --independent-by and the like, as before", .{journal});
                if (n != 0 and n != is.groups) return f.failed("the events of {s} were split with {s} --groups={d}, and the number of groups can't be changed (yet)", .{ journal, try keys_.optionsOf(a, is.split), is.groups });
                n = is.groups;
                if (want.len > 0 and !eql(u8, is.split, want)) {
                    was = try .of(a, is.split, f.methods, &f.why);
                    if (try keys.cant(a, was.?)) |why| return f.failed("{s}", .{why});
                }
            } else if (begunWhole(a, journal)) return f.failed("{s} was made by a server without --independent-by, and its events can't be split (yet)", .{journal});
            if (!given and !try serve.begun(a, journal)) say("the events are kept in {s} (--journal=none: nowhere)", .{journal});
            const mine = if (o.play and !std.mem.endsWith(u8, journal, ".play")) try with(a, journal, ".play") else journal;
            _ = try serve.lockFile(a, try with(a, mine, ".lock"), &f.why);
        }
        var split = want;
        if (several) {
            // (by itself it begins with all groups, if it is the first of the servers; else they say which it has)
            try h2.init();
            f.said = .{ .groups = n_said orelse 0, .keys = if (want.len > 0) keys else null };
            f.among = Fronts.enter(f, journal, want, if (n == 0) best(a) else n, try engines.rootOf(a), &f.why) catch |e| return e;
            const l = f.among.?.wait();
            split = l.split;
            try f.unfit(a, split, l.base());
            n = l.base();
            f.layout = blk: {
                const x = try a.create(Layout);
                x.* = .{ .base = n, .done = l.divisions[0 .. l.divisions.len - @intFromBool(l.pending() != null)] };
                break :blk x;
            };
            if (want.len == 0) keys = try .of(a, split, f.methods, &f.why) else if (!eql(u8, split, want)) {
                was = try .of(a, split, f.methods, &f.why);
                split = want;
            }
        } else if (files.exists(try with(a, journal, ".servers.copies")) and !o.play)
            return f.failed("{s} was one of several servers', which may have gone on without it: give --join, or their {s}", .{ journal, @import("cluster.zig").FILE });
        if (n == 0) n = best(a);
        if (f.among == null) {
            const x = try a.create(Layout);
            x.* = .{ .base = n };
            f.layout = x;
        }
        f.setKeys(keys);
        const dir = try std.fmt.allocPrintSentinel(a, "/tmp/raisinXXXXXX", .{}, 0); // (short, as the paths of sockets must be)
        if (mkdtemp(dir) == null) return f.failed("{s} can't be made", .{dir});
        f.dir = dir;
        const secret = if (f.among) |x| x.k.secret else if (o.secret.len > 0) o.secret else if (journal.len > 0) try with(a, journal, ".secret") else try with(a, f.dir, "/secret"); // (this run's)
        f.signer = try .init(a, secret, &f.why); // (made once, before the groups read it)

        // (an address in use is found before the groups start)
        var server: ?web.Server = if (eql(u8, o.addr, "none")) null else try .listen(a, o.addr, &f.handler, &f.why);
        var calls: ?h2.Server = null;
        var grpc_name: []const u8 = "";
        if (o.grpc.len > 0) {
            if (descriptor.len == 0) return f.failed("--grpc and --grpc_target need --descriptor_set=FILE, for the services", .{});
            const x = try web.Server.listen(a, o.grpc, &f.handler, &f.why);
            calls = .{ .fd = x.fd, .handler = &f.client };
            grpc_name = if (starts(u8, x.name, "unix:")) x.name else std.mem.trimEnd(u8, x.name["http://".len..], "/");
        }
        try h2.init();
        // (the groups may play: they have their own copies of their journals, or none that lasts)
        if (journal.len > 0 and !o.play and was == null and !several) try f.note(journal, want, n);
        try f.watch();

        f.groups = try a.alloc(Group, if (f.among != null) MOST else n);
        try f.grows(f.layout.live());
        f.leader = .{ .f = f, .number = 0, .grpc_path = "", .near = undefined, .grpc = undefined };
        f.secret = secret;
        f.journal = journal;
        f.web = server != null;
        f.calls = calls != null;
        if (journal.len > 0 and !o.play) f.ledger = try .start(journal, f, ledgerGroups, null);
        defer if (f.ledger) |l| l.close();
        if (f.among) |x| {
            f.room = try .init(journal, .front);
            f.keeper = .{ .k = x.k, .room = f.room.?, .program = try serve.where(a, o), .front = x, .ends = fullDisk };
            try f.keeper.start();
        }
        if (f.among) |x| {
            x.pass = pass;
            (try std.Thread.spawn(.{ .stack_size = 4 << 20 }, Fronts.starts, .{x})).detach();
            while (!x.reaches() and !f.stopped()) pause(20);
        } else {
            for (f.groups) |*g| {
                try f.startGroup(a, g, g.number, n, &.{ try with(a, "--secret=", secret), "--join=none" }, pass);
                // (the first alone, which may compile the program: the others find it done)
                if (g.number == 1) try f.waitFor(f.groups[0..1]);
            }
            try f.waitFor(f.groups);
        }
        // (the servers that have the group may be starting, too)
        if (server != null and f.among != null) {
            const until = h2.clock() + STARTING;
            var said = false;
            while (h2.clock() < until) : (pause(200)) {
                _ = f.fromLeader(a, f.latest(), "config") catch {
                    if (!said) say("waiting for the servers that have group {d}", .{f.latest().number});
                    said = true;
                    continue;
                };
                break;
            }
        }
        if (server != null) f.views = try f.startPages(keys, was) else if (keys.unknown.len > 0) return f.failed("{s}: there is no method {s}", .{ try keys_.optionsOf(a, split), keys.unknown[0] });
        if (was != null) {
            if (f.among) |x| try x.splits(was.?.split, want) else if (journal.len > 0 and !o.play) try f.note(journal, want, n);
            say("the events are split with {s} from now on", .{try keys_.optionsOf(a, want)});
        }
        var services: std.ArrayList([]const u8) = .empty;
        var it = std.mem.tokenizeScalar(u8, f.serves, ' ');
        while (it.next()) |s| try services.append(a, s);
        if (services.items.len == 0) for (f.methods) |m| {
            // (none of the groups is here)
            const name = m.path[1 .. std.mem.lastIndexOfScalar(u8, m.path, '/') orelse continue];
            for (services.items) |y| {
                if (eql(u8, y, name)) break;
            } else try services.append(a, name);
        };
        f.health.knows(services.items, true);
        if (f.among) |x| x.opened.store(true, .release);
        if (!f.web) f.release = f.releaseOf(a, f.latest());
        if (journal.len > 0 and !o.play) f.switches = live.Listener.start(a, journal, &f.switcher) catch |e| blk: {
            say("warning: --upgrade and --rollback will need the server stopped: {s}", .{files.why(e)});
            break :blk null;
        };
        defer if (f.switches) |l| l.close();
        if (calls) |*x| {
            say("grpc://{s}", .{grpc_name});
            _ = try std.Thread.spawn(.{}, h2.Server.work, .{x});
        }
        if (server) |*x| {
            say("{s}", .{x.name});
            _ = try std.Thread.spawn(.{}, web.Server.work, .{x});
        }

        // SIGTERM: no new requests, and those that were taken are answered, as each group does; SIGINT, or
        // a second signal: at once.
        const b = heard();
        if (b == 'g') {
            const g = for (f.everyone()) |*g| {
                if (g.over) break g;
            } else unreachable;
            return f.failed("group {d} has ended", .{g.number});
        }
        if (b == 'x') return f.failed("this server can't go on", .{});
        if (b == 't' or b == 'r' or b == 'f') {
            (try std.Thread.spawn(.{}, drain, .{ f, if (server) |*x| x else null, if (calls) |*x| x else null })).detach();
            if (heard() == 'd') {
                f.tidy();
                return @intFromBool(b == 'f');
            }
        }
        f.end(.INT);
        return @intFromBool(b == 'f');
    }

    fn fullDisk(x: *Keeper) void {
        @as(*Front, @alignCast(@fieldParentPtr("keeper", x))).notes('f');
    }

    // The groups that run here, for the ledger.
    fn ledgerGroups(owner: *anyopaque, a: Allocator) anyerror![]const load.Here {
        const f: *Front = @ptrCast(@alignCast(owner));
        var out: std.ArrayList(load.Here) = .empty;
        for (f.everyone()) |*g| {
            f.lock();
            const pid = if (g.child) |x| x.id else null;
            f.unlock();
            if (pid) |p| try out.append(a, .{ .number = g.number, .leads = if (f.among) |x| eql(u8, x.leaderOf(g.number), x.k.address) else true, .pid = p, .journal = try std.fmt.allocPrint(a, "{s}.group{d}", .{ f.journal, g.number }) });
        }
        return out.items;
    }

    // Notes which value of a key a client's request named. of: which independent key, or null: the related one.
    fn named(f: *Front, a: Allocator, k: *const Keys, group: u32, of: ?usize, v: []const u8) void {
        const l = f.ledger orelse return;
        l.named(group, of == null, if (of != null and k.keys.len > 1) std.fmt.allocPrint(a, "{s}={s}", .{ k.keys[of.?].field, v }) catch return else v);
    }

    fn drain(f: *Front, server: ?*web.Server, calls: ?*h2.Server) void {
        f.health.shutdown();
        pause(LEAVING);
        if (calls) |x| x.close();
        const until = h2.clock() + 5000;
        while (f.busy.load(.acquire) > 0 and h2.clock() < until) pause(2);
        if (server) |x| x.close(5000);
        if (f.among) |x| x.inside.close();
        f.end(.TERM);
        if (f.among) |x| if (!x.k.gone.load(.acquire)) x.leaves();
        // (what the groups said last is on its way to the clients)
        f.health.end();
        const last = h2.clock() + 1000;
        if (calls) |x| while (x.open() > 0 and h2.clock() < last) pause(2);
        if (f.among != null) @import("pass.zig").Passer.sent(last);
        f.notes('d');
    }

    /// Starts a group's process. It gives the keys root, root + of, and so on. more: what it is told of other servers.
    pub fn startGroup(f: *Front, a: Allocator, g: *Group, root: u32, of: u32, more: []const []const u8, pass: []const []const u8) !void {
        if (f.room) |r| r.arrives();
        var argv: std.ArrayList([]const u8) = .empty;
        try argv.append(a, try engines.ownPath(a));
        if (!native) try argv.append(a, "serve");
        try argv.appendSlice(a, &.{try std.fmt.allocPrint(a, "{s}{d}:{d}/{d}", .{ GROUP, g.number, root, of }) });
        try argv.appendSlice(a, more);
        try argv.appendSlice(a, pass);
        var related: std.ArrayList(u8) = .empty;
        for (f.methods) |*m| if (f.keysNow().place(m) == .related) try related.print(a, "{s},", .{m.name});
        if (related.items.len > 0) try argv.append(a, try with(a, "--%related=", related.items));
        try argv.append(a, if (!f.web) "--addr=none" else try with(a, "--addr=unix:", g.near.path));
        if (f.calls) try argv.append(a, try with(a, "--grpc=unix:", g.grpc_path));
        try argv.append(a, if (f.journal.len > 0) try std.fmt.allocPrint(a, "--journal={s}.group{d}", .{ f.journal, g.number }) else "--journal=none");
        try argv.append(a, if (native) try with(a, serve.AT, f.o.at) else f.o.program);
        // (one that was here before may have left them)
        for ([_][]const u8{ g.near.path, g.grpc_path, g.peers }) |x| if (x.len > 0) files.remove(x);
        const child = std.process.spawn(files.io, .{ .argv = argv.items, .stdin = .pipe, .stderr = .pipe, .pgid = 0 }) catch |e| return f.failed("group {d} can't be started: {s}", .{ g.number, files.why(e) });
        f.lock();
        defer f.unlock();
        g.waits = @as(usize, @intFromBool(f.web)) + @intFromBool(f.calls);
        g.up = g.waits == 0;
        g.child = child;
        if (f.stopping) _ = c.kill(child.id.?, .TERM);
        (try std.Thread.spawn(.{ .stack_size = 1 << 20 }, Group.hears, .{g})).detach();
    }

    /// Does a group's process take requests here?
    pub fn isHere(f: *Front, g: *const Group) bool {
        if (g.number == 0) return false;
        f.lock();
        defer f.unlock();
        return g.up and !g.over;
    }

    pub fn hasChild(f: *Front, g: *const Group) bool {
        f.lock();
        defer f.unlock();
        return g.child != null or f.stopping;
    }

    fn stopped(f: *Front) bool {
        f.lock();
        defer f.unlock();
        return f.stopping;
    }

    /// Returns once it does, or it ended.
    pub fn waitUp(f: *Front, g: *const Group) void {
        f.lock();
        defer f.unlock();
        while (!g.up and !g.over and g.child != null and !f.stopping) f.change.waitUncancelable(files.io, &f.mutex);
    }

    fn waitFor(f: *Front, some: []Group) !void {
        f.lock();
        defer f.unlock();
        for (some) |*g| {
            while (!g.up and !g.over and !f.stopping) f.change.waitUncancelable(files.io, &f.mutex);
            if (f.stopping) return f.failed("it was stopped", .{});
            if (g.over) return f.failed("group {d} didn't start", .{g.number});
        }
    }

    // Sends every group a signal, and waits until they have ended.
    fn end(f: *Front, sig: std.posix.SIG) void {
        f.lock();
        f.stopping = true;
        f.change.broadcast(files.io);
        for (f.everyone()) |*g| if (g.child) |x| {
            if (!g.over) _ = c.kill(x.id.?, sig);
        };
        for (f.everyone()) |*g| while (g.child != null and !g.over) f.change.waitUncancelable(files.io, &f.mutex);
        f.unlock();
        f.tidy();
    }

    fn tidy(f: *Front) void {
        if (f.dir.len == 0) return;
        for (f.everyone()) |g| for ([_][]const u8{ g.near.path, g.grpc_path, g.peers }) |x| if (x.len > 0) files.remove(x);
        files.remove(with(f.a, f.dir, "/secret") catch return);
        _ = c.rmdir(f.a.dupeSentinel(u8, f.dir, 0) catch return);
        f.dir = "";
    }

    const Noted = struct { split: []const u8, groups: u32, divided: u32 = 0 };

    // How the journal's events are split (FILE.groups).
    fn noted(f: *Front, journal: []const u8) !?Noted {
        const a = f.a;
        const path = try with(a, journal, ".groups");
        const text = files.read(a, path) catch |e| return if (e == error.FileNotFound) null else f.failed("{s}: {s}", .{ path, files.why(e) });
        var is = std.json.parseFromSliceLeaky(Noted, a, text, .{ .ignore_unknown_fields = true }) catch return f.failed("{s}: it can't be read", .{path});
        if (is.divided > 0) return f.failed("the events of {s} are those of a cluster that divided some of its groups, which this server can't do yet (design/clusters.md)", .{journal});
        is.split = try keys_.textOf(a, is.split);
        return is;
    }

    fn note(f: *Front, journal: []const u8, split: []const u8, n: u32) !void {
        const a = f.a;
        const path = try with(a, journal, ".groups");
        const text = try std.fmt.allocPrint(a, "{f}\n", .{std.json.fmt(.{ .split = split, .groups = n }, .{})});
        if (files.read(a, path)) |had| if (eql(u8, had, text)) return else {} else |_| {}
        writeSynced(a, path, text) catch |e| return f.failed("{s}: {s}", .{ path, files.why(e) });
    }

    // Would the groups give what the program does with all events of this journal?
    fn check(f: *Front, keys: *const Keys, n: u32, journal: []const u8) !i32 {
        const a = f.a;
        const o = &f.o;
        if (journal.len == 0) return f.failed("--independent-by=check:FIELD needs the journal of a server without --independent-by", .{});
        if (native) return f.failed("--independent-by=check is `raisin serve`'s: give it the program and --journal={s}", .{journal});
        var shared: command.Shared = try .init(a);
        const t = &shared.tools;
        const forms = t.formOptions(if (o.templates.len > 0) o.templates else std.fs.path.dirname(o.program) orelse ".") catch |e| return f.failed("{s}", .{files.why(e)});
        const flags = try std.mem.concat(a, []const u8, &.{ o.compiler.items, forms });
        const bytes = t.compile(o.program, flags) catch |e| return if (e == error.Failed) f.failed("{s}", .{t.why}) else e;
        const k = command.Keepers.start(t) catch |e| return if (e == error.Failed) f.failed("{s}", .{t.why}) else e;
        const conf = try keys.conf(a, null);
        const Spread = struct { []const u8, u32 };
        var spreads: std.ArrayList(Spread) = .empty;
        var it = keys.spreads.iterator();
        while (it.next()) |e| try spreads.append(a, .{ e.key_ptr.*, e.value_ptr.* });
        const got = k.askRelease(struct { same: bool, text: []const u8 }, a, warns, "check_split", .{
            journal, .{ .given = try k.disk.keep(bytes) },
            .{ .independent = conf.independent, .other = conf.other, .related = keys.related, .spread = keys.spread, .spreads = spreads.items },
            n,
        }) catch |e| return if (e == error.Failed) f.failed("--independent-by=check: {s}", .{k.why}) else e;
        files.put(1, got.text);
        return @intFromBool(!got.same);
    }

    fn warns(text: []const u8) void {
        files.put(2, text);
    }

    // ---- signals

    var signals: [2]c.fd_t = .{ -1, -1 };

    fn signaled(sig: std.posix.SIG) callconv(.c) void {
        const b = [_]u8{if (sig == .TERM) 't' else 'i'};
        _ = c.write(signals[1], &b, 1);
    }

    pub fn notes(_: *Front, b: u8) void {
        _ = c.write(signals[1], &[_]u8{b}, 1);
    }

    fn heard() u8 {
        var b: [1]u8 = undefined;
        while (c.read(signals[0], &b, 1) != 1) {}
        return b[0];
    }

    fn watch(_: *Front) !void {
        if (c.pipe(&signals) != 0) return error.InputOutput;
        for (signals) |fd| _ = c.fcntl(fd, c.F.SETFD, @as(c_int, c.FD_CLOEXEC));
        const act = std.posix.Sigaction{ .handler = .{ .handler = signaled }, .mask = std.posix.sigemptyset(), .flags = std.posix.SA.RESTART };
        std.posix.sigaction(.TERM, &act, null);
        std.posix.sigaction(.INT, &act, null);
    }

    // ---- gRPC: a client's request

    fn clientEvent(h: *h2.Handler, s: *h2.Stream, e: h2.Event) void {
        const f: *Front = @alignCast(@fieldParentPtr("client", h));
        switch (e) {
            .taken => unreachable, // (of calls)
            .message => |data| f.came(s, data) catch |why| s.end(null, .{ .code = .INTERNAL, .message = files.why(why) }) catch {},
            .closed => if (starts(u8, s.path.items, grpc.HEALTH)) f.health.left(s) else if (s.owner) |x| f.left(@ptrCast(@alignCast(x))),
        }
    }

    fn came(f: *Front, s: *h2.Stream, data: []const u8) !void {
        const path = s.path.items;
        if (after(path, grpc.HEALTH)) |name| return f.health.answer(s, name, data);
        var arena: std.heap.ArenaAllocator = .init(gpa);
        defer arena.deinit();
        const a = arena.allocator();
        const m = for (f.keysNow().methods) |*m| {
            if (eql(u8, m.path, path)) break m;
        } else return s.end(null, .{ .code = .UNIMPLEMENTED, .message = try std.fmt.allocPrint(a, "{s}: there is no such method", .{path}) });
        const k = f.keysNow();
        const place = k.place(m);
        const related = keys_.has(m, k.related);
        const wants: [2]?*const proto.Field = switch (place) {
            .one => |x| .{ keys_.has(m, x.field).?, related },
            .related => .{ related, null },
            else => .{ null, null },
        };
        var which: std.ArrayList(*const proto.Field) = .empty;
        for (wants) |w| if (w) |x| try which.append(a, x);
        const values = proto.plain(a, m.input, data, which.items) catch return s.end(null, .{ .code = .INVALID_ARGUMENT, .message = "proto: cannot parse invalid wire-format data" });
        switch (place) {
            .one => |x| {
                const r = if (related != null) values[1] else "";
                if (k.needsRelated(x.of) and r.len == 0) return s.end(null, if (related == null)
                    .{ .code = .UNIMPLEMENTED, .message = try std.fmt.allocPrint(a, "{s}: its request has no field {s}, which this server, with --spread, needs as well as {s} to tell which group it is for", .{ path, k.related, x.field }) }
                else
                    .{ .code = .INVALID_ARGUMENT, .message = try std.fmt.allocPrint(a, "{s}: its request names no {s}, which this server, with --spread, needs as well as {s} to tell which group it is for", .{ path, k.related, x.field }) });
                return f.passOn(s, m, data, .{ .kind = .one, .of = x.of, .v = values[0], .r = r });
            },
            .related => return f.passOn(s, m, data, .{ .kind = .related, .r = values[0] }),
            .every => return f.passOn(s, m, data, .{ .kind = .every }),
            .none => return s.end(null, .{ .code = .UNIMPLEMENTED, .message = try std.fmt.allocPrint(a, "{s}: its request has no field {s}, so this server, which is split by it, can't tell which group it is for", .{ path, try k.names(a) }) }),
        }
    }

    fn passOn(f: *Front, s: *h2.Stream, m: *const proto.Method, data: []const u8, route: Route) !void {
        const ordered = route.kind == .related and !m.streaming;
        if (ordered) f.relating.lockUncancelable(files.io);
        defer if (ordered) f.relating.unlock(files.io);
        const l = f.layoutNow();
        const k = f.keysNow();
        const to = try route.to(gpa, l, k);
        if (!s.conn.ordered) {
            var arena: std.heap.ArenaAllocator = .init(gpa);
            defer arena.deinit();
            for (to) |g| {
                if (route.kind == .one) f.named(arena.allocator(), k, g + 1, route.of, route.v);
                if (route.r.len > 0 or route.kind == .related) f.named(arena.allocator(), k, g + 1, null, route.r);
            }
        }
        const x = try gpa.create(Passing);
        // (of several servers, the one that leads says in which order the groups take what several of them do)
        const elsewhere = to.len > 1 and ordered and f.among != null and !f.among.?.leads();
        const n = if (elsewhere) 1 else to.len;
        if (ordered) f.ordered += 1;
        x.* = .{ .f = f, .s = s.keep(), .path = m.path, .data = try gpa.dupe(u8, data), .streaming = m.streaming, .route = route, .to = to, .n = f.ordered, .began = if (s.conn.ordered) 0 else files.now(), .left = n, .waits = n };
        x.route.v = try gpa.dupe(u8, route.v);
        x.route.r = try gpa.dupe(u8, route.r);
        const parts = try gpa.alloc(*Part, n);
        defer gpa.free(parts);
        for (parts, to[0..n], 0..) |*p, g, i| {
            p.* = try gpa.create(Part);
            p.*.* = .{ .x = x, .g = if (elsewhere) &f.leader else &f.groups[g], .first = i == 0, .until = h2.clock() + HOLDING, .epoch = if (elsewhere) null else l.epoch(g) };
        }
        f.lock();
        try x.parts.appendSlice(gpa, parts);
        for (parts) |p| f.counts(p);
        f.unlock();
        if (!m.streaming) _ = f.busy.fetchAdd(1, .acq_rel);
        s.owner = x;
        for (parts) |p| f.calls_(p);
    }

    fn calls_(f: *Front, p: *Part) void {
        const x = p.x;
        const to = if (f.among == null or f.isHere(p.g)) &p.g.grpc else f.among.?.target(p.g.number, p.tries) orelse return made(p, error.Unavailable, "");
        to.call(.{ .path = x.path, .data = x.data, .timeout = x.s.timeout, .epoch = p.epoch, .owner = p, .made = made }) catch f.over(p, .{ .code = .UNAVAILABLE, .message = "no memory" });
    }

    // (with locks of the connection's)
    fn made(owner: *anyopaque, stream: error{Unavailable}!*h2.Stream, _: []const u8) void {
        const p: *Part = @ptrCast(@alignCast(owner));
        const f = p.x.f;
        const s = stream catch return again_(p);
        f.lock();
        if (p.far) |had| had.drop();
        p.far = s;
        const gone = p.x.gone;
        f.unlock();
        if (gone) if (std.Thread.spawn(.{ .stack_size = 1 << 20 }, cancels, .{s.keep()})) |t| t.detach() else |_| {};
    }

    // (not by this thread, where a connection of the client's could be waited for)
    fn again_(p: *Part) void {
        const t = std.Thread.spawn(.{ .stack_size = 1 << 20 }, unreached, .{p}) catch return;
        t.detach();
    }

    fn unreached(p: *Part) void {
        const f = p.x.f;
        if (f.among != null and h2.clock() < p.until) {
            // (the group is on its way to another server, or another is to lead it)
            pause(20);
            p.tries += 1;
            f.lock();
            const gone = p.x.gone;
            f.unlock();
            if (!gone) return f.calls_(p);
        }
        p.x.f.over(p, .{ .code = .UNAVAILABLE, .message = "the group can't be reached" });
    }

    fn cancels(s: *h2.Stream) void {
        s.cancel();
        s.drop();
    }

    // (by the thread of the group's connection)
    fn farEvent(_: *h2.Handler, s: *h2.Stream, e: h2.Event) void {
        const p: *Part = @ptrCast(@alignCast(s.owner.?));
        const x = p.x;
        const f = x.f;
        switch (e) {
            .taken => {
                f.lock();
                const all = !p.taken and x.waits == 1;
                if (!p.taken) x.waits -= 1;
                p.taken = true;
                f.unlock();
                if (all and x.streaming) x.s.open();
            },
            .message => |data| {
                if (x.streaming) {
                    if (!(x.s.send(data) catch false)) f.fails(x, .{ .code = .RESOURCE_EXHAUSTED, .message = "too many messages behind" });
                } else if (p.first and x.reply == null) x.reply = gpa.dupe(u8, data) catch null;
            },
            .closed => |how| if (p.epoch != null and how.status.code == .UNAVAILABLE and eql(u8, how.status.message, divide.STALE)) {
                // (see resends)
                f.lock();
                defer f.unlock();
                f.uncounts(p);
                p.until = h2.clock() + DIVIDING;
                f.staled.append(gpa, p) catch @panic("no memory");
            } else if (how.retry and !p.taken and f.among != null) again_(p) else f.over(p, how.status),
        }
    }

    // That is the answer of a stream: the other groups' streams aren't wanted any more.
    fn fails(f: *Front, x: *Passing, how: h2.Status) void {
        x.s.end(null, how) catch {};
        f.lets(x);
    }

    // The groups needn't go on with it.
    fn lets(f: *Front, x: *Passing) void {
        var some: std.ArrayList(*h2.Stream) = .empty;
        defer some.deinit(gpa);
        f.lock();
        for (x.parts.items) |p| if (p.far) |s| some.append(gpa, s.keep()) catch s.drop();
        f.unlock();
        for (some.items) |s| cancels(s);
    }

    // A group has answered.
    fn over(f: *Front, p: *Part, how: h2.Status) void {
        const x = p.x;
        if (f.ledger) |l| if (!x.streaming and x.began > 0) {
            const ns = files.now() - x.began;
            if (p.g.number > 0) l.waited(p.g.number, ns) else for (x.to) |g| l.waited(g + 1, ns);
        };
        f.lock();
        f.uncounts(p);
        x.left -= 1;
        const ends_all = x.left == 0;
        const fresh = how.code != .OK and x.failure == null;
        if (fresh) x.failure = .{ .code = how.code, .message = gpa.dupe(u8, how.message) catch "" };
        // (once all are over, nobody else has it but the client's stream)
        const ends = !x.ended and (ends_all or x.streaming and fresh);
        if (ends) x.ended = true;
        f.unlock();
        if (ends) {
            x.s.end(if (x.streaming or x.failure != null) null else x.reply, x.failure orelse .{}) catch {};
            if (!x.streaming) _ = f.busy.fetchSub(1, .acq_rel);
        }
        if (fresh and x.streaming and !ends_all) f.lets(x);
        if (!ends_all) return;
        f.lock();
        const gone = x.gone;
        x.left = std.math.maxInt(usize); // (all is over, and so said)
        f.unlock();
        if (gone) f.forget(x);
    }

    // The client has its answer, or is gone.
    fn left(f: *Front, x: *Passing) void {
        f.lock();
        x.gone = true;
        const all = x.left == std.math.maxInt(usize);
        f.unlock();
        if (all) f.forget(x) else f.lets(x);
    }

    fn forget(_: *Front, x: *Passing) void {
        for (x.parts.items) |p| {
            if (p.far) |s| s.drop();
            gpa.destroy(p);
        }
        if (x.reply) |r| gpa.free(r);
        if (x.failure) |e| gpa.free(e.message);
        x.s.drop();
        gpa.free(x.data);
        x.parts.deinit(gpa);
        gpa.free(x.to);
        gpa.free(x.route.v);
        gpa.free(x.route.r);
        gpa.destroy(x);
    }

    // ---- pages, and forms

    fn answerWeb(h: *web.Handler, a: Allocator, r: *const web.Request) anyerror!web.Answer {
        const f: *Front = @alignCast(@fieldParentPtr("handler", h));
        if (starts(u8, r.path, INSIDE)) return web.Answer.text(a, 404, "404 page not found");
        const reads = eql(u8, r.method, "GET") or eql(u8, r.method, "HEAD");
        const name_ = r.path[(if (std.mem.lastIndexOfScalar(u8, r.path, '/')) |i| i + 1 else 0)..];
        if (serve.Serve.reads(r.*) or reads and std.mem.indexOfScalar(u8, name_, '.') != null) return f.page(a, r); // (/admin/style.css)
        const k = f.keysNow();
        const name = postedTo(r.path);
        const query = serve.pairs(a, r.query) catch |e| return serve.Serve.notRead(a, e);
        const posted = Posted{ .a = a, .query = query, .r = r, .form = if (reads) &.{} else serve.pairs(a, if (isForm(r)) r.body else "") catch |e| return serve.Serve.notRead(a, e) };
        const said = k.other(name);
        var of: usize = 0;
        const v = if (said) |x| blk: {
            of = x.of;
            break :blk posted.get(x.field);
        } else for (k.keys, 0..) |x, i| {
            if (posted.get(x.field)) |v| {
                of = i;
                break v;
            }
        } else null;
        const related = if (reads or k.related.len == 0) null else posted.get(k.related);
        if (v == null) if (related) |b| {
            const l = f.layoutNow();
            const to = try l.some(a, k, b);
            for (to) |g| f.named(a, k, g + 1, null, b);
            if (f.among) |x| if (try x.k.pass(a, r)) |got| return got; // (see passOn)
            return f.toAll(a, r, l, to, b);
        };
        const field = if (said) |x| x.field else k.keys[of].field;
        if (v == null) return web.Answer.text(a, 400, try std.fmt.allocPrint(a, "This server is split by {s}: say which, as in {s}?{s}=...", .{ try k.names(a), r.path, field }));
        if (k.needsRelated(of) and (related orelse @as([]const u8, "")).len == 0)
            return web.Answer.text(a, 400, try std.fmt.allocPrint(a, "This server is split by {s}, with --spread: say {s} as well, as in {s}?{s}=...&{s}=...", .{ try k.names(a), k.related, r.path, field, k.related }));
        const until = h2.clock() + DIVIDING;
        while (true) {
            const l = f.layoutNow();
            const to = l.one(k, of, v.?, related orelse "");
            if (!reads) {
                f.named(a, k, to + 1, of, v.?);
                if (related) |b| f.named(a, k, to + 1, null, b);
            }
            const got = try toOne(a, r, &f.groups[to], l.epoch(to));
            if (!isStale(&got)) return got;
            if (!f.newer(l, until)) return unavailable(a, "the group is being divided");
        }
    }

    // What a form or POST at a path is for: /NAME or /api/NAME.
    fn postedTo(path: []const u8) []const u8 {
        var parts = std.mem.splitScalar(u8, std.mem.trim(u8, path, "/"), '/');
        const first = parts.first();
        return if (eql(u8, first, "api") or eql(u8, first, "admin")) parts.next() orelse first else first;
    }

    fn isForm(r: *const web.Request) bool {
        return starts(u8, r.header("Content-Type") orelse "", "application/x-www-form-urlencoded");
    }

    const Posted = struct {
        a: Allocator,
        query: []const serve.Pair,
        form: []const serve.Pair,
        r: *const web.Request,

        // The value of a field: in the address, or else in what was posted, a form's or JSON's.
        fn get(p: Posted, field: []const u8) ?[]const u8 {
            for ([_][]const serve.Pair{ p.query, p.form }) |all| for (all) |x| if (eql(u8, x.name, field)) return x.value;
            if (!starts(u8, p.r.header("Content-Type") orelse "", "application/json")) return null;
            const x = std.json.parseFromSliceLeaky(Value, p.a, p.r.body, .{ .parse_numbers = false }) catch return null;
            if (x != .object) return null;
            return switch (x.object.get(field) orelse return null) {
                .string, .number_string => |s| s,
                else => null,
            };
        }
    };

    // Did a group not take it, as it was divided, and this server doesn't know that yet?
    fn isStale(x: *const web.Answer) bool {
        if (x.status != 503) return false;
        return for (x.headers) |h| {
            if (std.ascii.eqlIgnoreCase(h.name, divide.EPOCH)) break true;
        } else false;
    }

    // epoch: what is known of the group's divisions, or null: that makes no difference.
    fn toOne(a: Allocator, asked: *const web.Request, g: *Group, epoch: ?u32) !web.Answer {
        const f = g.f;
        var headers: std.ArrayList(web.Header) = .empty;
        for (asked.headers) |h| if (!std.ascii.eqlIgnoreCase(h.name, divide.EPOCH)) try headers.append(a, h);
        if (epoch) |n| try headers.append(a, .{ .name = divide.EPOCH, .value = try std.fmt.allocPrint(a, "{d}", .{n}) });
        var own = asked.*;
        own.headers = headers.items;
        const r = &own;
        const began = files.now();
        defer if (f.ledger) |l| if (!eql(u8, r.method, "GET") and !eql(u8, r.method, "HEAD")) l.waited(g.number, files.now() - began);
        if (f.among == null or f.isHere(g)) if (g.near.ask(a, r)) |got| return got else |e| if (e != error.Gone or f.among == null) return if (e == error.Gone) gone_(a, g) else e;
        return (try f.among.?.page(a, r, g.number)) orelse gone_(a, g);
    }

    fn gone_(a: Allocator, g: *Group) !web.Answer {
        return unavailable(a, try std.fmt.allocPrint(a, "group {d} can't be reached", .{g.number}));
    }

    /// Has each of n done at the same time.
    fn each(n: usize, of: anytype, comptime does: fn (@TypeOf(of), usize) void) void {
        var threads: [MOST]?std.Thread = undefined;
        for (1..@max(n, 1)) |i| threads[i] = std.Thread.spawn(.{ .stack_size = 1 << 20 }, does, .{ of, i }) catch blk: {
            does(of, i);
            break :blk null;
        };
        if (n > 0) does(of, 0);
        for (1..@max(n, 1)) |i| if (threads[i]) |t| t.join();
    }

    // Has several groups take a form or POST that names only the --related-by field: it is answered once all
    // have, with the first one's answer, or the first that failed.
    // r_: that field's value.
    fn toAll(f: *Front, a: Allocator, r: *const web.Request, first: *const Layout, some: []const u32, r_: []const u8) !web.Answer {
        const Each = struct {
            f: *Front,
            r: *const web.Request,
            l: *const Layout,
            to: []const u32,
            arenas: []std.heap.ArenaAllocator,
            got: []web.Answer,
            fn does(x: @This(), i: usize) void {
                x.got[i] = toOne(x.arenas[i].allocator(), x.r, &x.f.groups[x.to[i]], x.l.epoch(x.to[i])) catch .{ .status = 500 };
            }
        };
        const until = h2.clock() + DIVIDING;
        var l = first;
        var to = some;
        var had: ?web.Answer = null; // the answer so far
        while (true) {
            const x = Each{ .f = f, .r = r, .l = l, .to = to, .arenas = try a.alloc(std.heap.ArenaAllocator, to.len), .got = try a.alloc(web.Answer, to.len) };
            for (x.arenas) |*y| y.* = .init(gpa);
            defer for (x.arenas) |y| y.deinit();
            each(to.len, x, Each.does);
            var again_to: std.ArrayList(u32) = .empty;
            for (x.got, to) |*y, g| {
                if (isStale(y)) {
                    try again_to.append(a, g);
                } else if (had == null or had.?.status < 400 and y.status >= 400) had = try copied(a, y);
            }
            if (again_to.items.len == 0) return had.?;
            const was = l;
            if (!f.newer(l, until)) return unavailable(a, "a group is being divided");
            l = f.layoutNow();
            var since: u32 = 0;
            for (was.done) |d| since = d.new;
            try l.halves(a, &again_to, r_, since);
            to = again_to.items;
        }
    }

    fn copied(a: Allocator, best_: *const web.Answer) !web.Answer {
        const headers = try a.alloc(web.Header, best_.headers.len);
        for (headers, best_.headers) |*to_, h| to_.* = .{ .name = try a.dupe(u8, h.name), .value = try a.dupe(u8, h.value) };
        return .{ .status = best_.status, .headers = headers, .body = try a.dupe(u8, best_.body) };
    }

    // ---- pages made of what all groups have

    pub fn keysNow(f: *const Front) *const Keys {
        return @atomicLoad(*const Keys, &f.keys, .acquire);
    }

    fn setKeys(f: *Front, k: *const Keys) void {
        @atomicStore(*const Keys, &f.keys, k, .release);
    }

    // ---- another release (release/together.ray)

    const Round = struct { i32, i32, []const u8 };
    const Ask = struct { u32, []const u8 };

    fn passes(x: *live.Server, a: Allocator, line_: []const u8, what: live.What, fd: c.fd_t) anyerror!bool {
        const f: *Front = @alignCast(@fieldParentPtr("switcher", x));
        if (f.changing.swap(true, .acquire)) {
            live.tell(a, fd, "raisin: the program is being rolled back or upgraded already\n\x001\n", .{});
            return true;
        }
        defer f.changing.store(false, .release);
        errdefer x.why = f.why;
        const status = try f.changes(a, line_, what, fd);
        live.tell(a, fd, "\x00{d}\n", .{status});
        return true;
    }

    fn changes(f: *Front, a: Allocator, asked: []const u8, what: live.What, fd: c.fd_t) !i32 {
        var line_ = asked;
        if (f.among) |x| {
            // (no division begins from here on, once the server that leads was told of this: list.ray's _may_divide)
            pause(500);
            if (x.now()) |l| if (l.pending()) |d| return f.failed("group {d} is being divided: ask again once that is done", .{d.of});
        }
        if (what == .note or what == .key) return error.InvalidArgument;
        if (what == .upgrade) {
            const u = what.upgrade;
            if (u.descriptor.len > 0) {
                const path = if (std.fs.path.isAbsolute(u.descriptor)) u.descriptor else try std.fs.path.join(a, &.{ u.dir, u.descriptor });
                const set = files.read(a, path) catch |e| return f.failed("{s}: {s}", .{ path, files.why(e) });
                const methods = (proto.Pool.init(a, set) catch return f.failed("{s}: not a descriptor set", .{path})).methods;
                const was = f.keysNow();
                const now: *const Keys = try .of(a, was.split, methods, &f.why);
                if (try now.moves(a, was)) |why| return f.failed("{s}\nNot upgraded: all groups go on as before.", .{why});
            }
            // (others are to have the same program)
            if (f.among != null) line_ = for (f.live_()) |*g| {
                if (!f.isHere(g)) continue;
                const got = try live.askText(a, try f.journalOf(a, g), try std.fmt.allocPrint(a, "--key {f}", .{std.json.fmt(u, .{})})) orelse continue;
                if (got.status != 0) return f.failed("{s}", .{std.mem.trim(u8, after(got.text, "raisin: ") orelse got.text, " \n")});
                break std.mem.trim(u8, got.text, "\n");
            } else return f.failed("the program doesn't run on this server: ask beside another one (--servers says what each has)", .{});
        }
        const shared = try a.create(command.Shared);
        shared.* = try .init(gpa);
        const k = command.Keepers.start(&shared.tools) catch |e| return if (e == error.Failed) f.failed("{s}", .{shared.tools.why}) else e;
        const away: []const []const u8 = if (f.among) |x| try x.away(a) else &.{};
        var rounds: std.ArrayList([]const Round) = .empty;
        while (true) {
            const got = k.askRelease(struct { text: []const u8, ask: []const Ask, status: i32 }, a, warns, "all_groups", .{ line_, f.layoutNow().live(), rounds.items, away }) catch |e| return if (e == error.Failed) f.failed("{s}", .{k.why}) else e;
            if (got.ask.len == 0) {
                if (f.among == null) f.follows(f.releaseOf(a, f.latest())) catch |e| say("the pages stay those of the version before: {s}", .{if (e == error.Failed) f.why else files.why(e)});
                live.tell(a, fd, "{s}", .{got.text});
                return got.status;
            }
            var b: [1]u8 = undefined;
            if (c.recv(fd, &b, 1, c.MSG.DONTWAIT) == 0) return 1; // (whoever asked has given up)
            try rounds.append(a, try f.askGroups(a, got.ask));
        }
    }

    // Asks groups, each its line. Those that one server leads take turns, so that it has cores left for what it serves.
    fn askGroups(f: *Front, a: Allocator, all: []const Ask) ![]const Round {
        const Each = struct {
            f: *Front,
            all: []const Ask,
            by: []const []const u8, // who leads each
            arenas: []std.heap.ArenaAllocator,
            out: []Round,

            fn does(x: @This(), i: usize) void {
                for (x.by[0..i]) |y| if (eql(u8, y, x.by[i])) return; // (the first of them does them all)
                for (x.all[i..], x.by[i..], x.out[i..], x.arenas[i..]) |y, by, *to, *arena| if (eql(u8, by, x.by[i])) {
                    const got = x.f.askGroup(arena.allocator(), &x.f.groups[y[0] - 1], y[1]) catch |e| live.Answer{ .text = files.why(e), .status = 1 };
                    to.* = .{ @intCast(y[0]), got.status, got.text };
                };
            }
        };
        const n = all.len;
        const x = Each{ .f = f, .all = all, .by = blk: {
            const by = try a.alloc([]const u8, n);
            for (by, all) |*to, y| to.* = if (f.among) |z| z.leaderOf(y[0]) else "";
            break :blk by;
        }, .arenas = try a.alloc(std.heap.ArenaAllocator, n), .out = try a.alloc(Round, n) };
        for (x.arenas) |*y| y.* = .init(gpa);
        defer for (x.arenas) |y| y.deinit();
        each(n, x, Each.does);
        for (x.out) |*y| y[2] = try a.dupe(u8, y[2]);
        return x.out;
    }

    // ... again for a while, if it has no leader, or that one ended: asked twice, nothing is done twice.
    fn askGroup(f: *Front, a: Allocator, g: *Group, line_: []const u8) !live.Answer {
        const until = h2.clock() + 30_000;
        var last = live.Answer{ .text = try std.fmt.allocPrint(a, "group {d} can't be reached", .{g.number}), .status = 1 };
        var n: usize = 0;
        while (true) : (n += 1) {
            const got = if (f.isHere(g)) try live.askText(a, try f.journalOf(a, g), line_) else if (f.among) |x| blk: {
                const to = x.changesAt(g.number, n) orelse break :blk null;
                break :blk live.Answer.of(x.k.askBack(a, to, @intCast(g.number), line_) catch "");
            } else null;
            if (got) |y| {
                last = y;
                if (y.status == 0) return y;
                const passing = for ([_][]const u8{ "no copy of the server leads", "leads no more: ask again", "can't be reached any more", "can't be asked", "being rolled back or upgraded already" }) |t| {
                    if (std.mem.indexOf(u8, y.text, t) != null) break true;
                } else false;
                if (!passing) return y;
            }
            if (h2.clock() > until or f.stopped()) return last;
            pause(200);
        }
    }

    fn journalOf(f: *const Front, a: Allocator, g: *const Group) ![]const u8 {
        return std.fmt.allocPrint(a, "{s}.group{d}", .{ f.journal, g.number });
    }

    /// Which release a group runs here.
    pub fn releaseOf(f: *const Front, a: Allocator, g: *const Group) []const u8 {
        if (f.journal.len == 0) return "";
        return std.mem.trim(u8, files.read(a, std.fmt.allocPrint(a, "{s}.group{d}.releases/current", .{ f.journal, g.number }) catch return "") catch "", " \n");
    }

    /// The last of the groups runs that release now, and so all do: the pages are made with that one's.
    pub fn follows(f: *Front, release: []const u8) !void {
        if (release.len == 0 or eql(u8, release, f.release) or h2.clock() - f.tried < 2000) return;
        const own = try gpa.dupe(u8, release);
        f.tried = h2.clock();
        const g = f.latest();
        // (that server can have the release already, and not run it yet)
        const set = (try f.ofRelease(f.a, g, "methods", release)).body;
        _ = try f.ofRelease(f.a, g, "config", release);
        const keys = if (set.len > 0) blk: {
            const methods = (proto.Pool.init(f.a, set) catch return f.failed("its descriptor set can't be read", .{})).methods;
            break :blk try Keys.of(f.a, f.keysNow().split, methods, &f.why);
        } else f.keysNow();
        if (f.web) @atomicStore(*Views, &f.views, try f.startPages(keys, null), .release);
        f.setKeys(keys);
        f.tried = 0;
        f.release = own;
    }

    fn ofRelease(f: *Front, a: Allocator, g: *Group, comptime what: []const u8, release: []const u8) !web.Answer {
        const got = try f.fromLeader(a, g, what);
        return if (eql(u8, ranOf(&got), release)) got else error.NotYet;
    }

    fn ranOf(got: *const web.Answer) []const u8 {
        return for (got.headers) |h| {
            if (std.ascii.eqlIgnoreCase(h.name, RAN)) break h.value;
        } else "";
    }

    fn fromLeader(f: *Front, a: Allocator, g: *Group, comptime what: []const u8) !web.Answer {
        const r = web.Request{ .method = "GET", .path = INSIDE ++ what, .target = "/%25group/" ++ what, .headers = &.{} };
        const got = if (f.among) |x| (if (eql(u8, x.leaderOf(g.number), x.k.address)) try toOne(a, &r, g, null) else try x.page(a, &r, g.number) orelse return error.Gone) else try toOne(a, &r, g, null);
        return if (got.status == 200) got else error.Gone;
    }

    /// Another of the servers was given more keys: these hold from now on.
    /// error.Failed: this server can't be one of those that split their events so (why).
    pub fn unfit(f: *Front, a: Allocator, split: []const u8, n: u32) !void {
        if (f.said.groups != 0 and f.said.groups != n) return f.failed("the servers have {d} groups, and that can't be changed (yet)", .{n});
        const keys = f.said.keys orelse return;
        if (eql(u8, keys.split, split)) return;
        const was: *const Keys = try .of(a, split, f.methods, &f.why);
        if (try keys.cant(a, was)) |why| return f.failed("{s}", .{why});
    }

    pub fn takesKeys(f: *Front, a: Allocator, split: []const u8) !void {
        if (eql(u8, f.keysNow().split, split)) return;
        const keys: *const Keys = try .of(a, split, f.keysNow().methods, &f.why);
        if (f.web) @atomicStore(*Views, &f.views, try f.startPages(keys, null), .release);
        f.setKeys(keys);
        say("the events are split with {s} from now on", .{try keys_.optionsOf(a, split)});
    }

    fn startPages(f: *Front, keys: *const Keys, was: ?*const Keys) !*Views {
        const a = f.a;
        const n = @max(f.o.readers, 1);
        const got = f.fromLeader(a, f.latest(), "config") catch return f.failed("group {d} can't be reached", .{f.latest().number});
        f.release = ranOf(&got);
        var conf = try std.json.parseFromSliceLeaky(Value, a, got.body, .{ .parse_numbers = false });
        // (as a group's, but that it runs nothing)
        for ([_][]const u8{ "keys", "releases", "resume", "feed", "lazy", "follows", "tells", "proposes", "divided" }) |k| _ = conf.object.orderedRemove(k);
        try conf.object.put(a, "id", .{ .string = try std.fmt.allocPrint(a, "{x}", .{@as(u64, @intCast(files.now()))}) });
        try conf.object.put(a, "journal", .{ .string = "" });
        try conf.object.put(a, "split", try std.json.parseFromSliceLeaky(Value, a, try std.fmt.allocPrint(a, "{f}", .{std.json.fmt(try keys.conf(a, was), .{ .emit_strings_as_arrays = false })}), .{}));
        const v = try a.create(Views);
        v.* = .{ .f = f, .keys = keys, .conf = try std.fmt.allocPrint(a, "[{f}]", .{std.json.fmt(conf, .{})}), .pages = try a.alloc(Page, n) };
        for (v.pages) |*p| p.* = .{ .has = &.{} };
        v.pool = .{ .root = try engines.rootOf(a), .signer = &f.signer, .fixed = if (f.o.now.len > 0) serve.seconds(f.o.now) else null, .site = try f.siteNow(a), .answer = answer, .ready = ready };
        v.pool.start(n) catch |e| return if (e == error.Failed) f.failed("{s}", .{v.pool.why}) else e;
        return v;
    }

    // What the groups' release is served from, if that is a native program.
    fn siteNow(f: *Front, a: Allocator) !?*const @import("site.zig").Site {
        if (!native) return null;
        const got = f.fromLeader(a, f.latest(), "site") catch return f.site;
        const about = try a.create(abouts.About);
        about.* = try abouts.of(a, got.body) orelse return f.site;
        return if (about.site) |*x| x else f.site;
    }

    fn ready(p: *pages.Pool, m: *pages.Maker) anyerror!void {
        const v: *Views = @alignCast(@fieldParentPtr("pool", p));
        _ = try m.ray.callWith("start", v.conf);
    }

    const Making = struct { job: pages.Job = .{ .does = makes }, f: *Front, a: Allocator, r: *const web.Request, got: anyerror!web.Answer = error.Unexpected };

    fn page(f: *Front, a: Allocator, r: *const web.Request) !web.Answer {
        var x = Making{ .f = f, .a = a, .r = r };
        @atomicLoad(*Views, &f.views, .acquire).pool.do(&x.job);
        return x.got;
    }

    fn makes(j: *pages.Job, m: *pages.Maker) void {
        const x: *Making = @fieldParentPtr("job", j);
        x.got = x.f.make(x.a, x.r, m);
    }

    fn make(f: *Front, a: Allocator, r: *const web.Request, m: *pages.Maker) !web.Answer {
        const v: *Views = @alignCast(@fieldParentPtr("pool", m.pool));
        const p = &v.pages[m.n];
        _ = p.arena.reset(.{ .retain_with_limit = 16 << 20 });
        p.next = null;
        p.gone = null;
        p.stale = false;
        p.layout = f.layoutNow();
        p.has = try p.arena.allocator().alloc(?State, p.layout.live());
        @memset(p.has, null);
        const until = h2.clock() + DIVIDING;
        const request = serve.Serve.pageRequest(a, r, f.o.proxy, f.o.now) catch |e| return serve.Serve.notRead(a, e);
        // Each group is asked for what the page needs as it turns out to. If one took an event in between, the
        // page is made again, and gets all of that at once.
        var tries: usize = 0;
        while (true) : (tries += 1) {
            p.moved = false;
            const got = m.ray.call("handle", .{request}) catch |e| {
                if (p.stale) {
                    if (!f.newer(p.layout, until)) return unavailable(a, "a group is being divided");
                    p.stale = false;
                    p.gone = null;
                    p.next = null;
                    p.layout = f.layoutNow();
                    p.has = try p.arena.allocator().alloc(?State, p.layout.live());
                    @memset(p.has, null);
                    tries = 0;
                    continue;
                }
                if (p.gone) |g| return unavailable(a, try std.fmt.allocPrint(a, "group {d} can't be reached", .{g.number}));
                if (p.moved and tries < 10) {
                    f.again(p) catch |e2| if (e2 != error.Failed) return e2;
                    continue;
                }
                const why = if (e == error.Failed) std.mem.trim(u8, m.ray.why, " \n") else files.why(e);
                std.debug.print("{s}\n", .{why});
                return web.Answer.text(a, 500, why);
            };
            var asks_: []const u8 = "";
            return try pages.answerOf(a, got, m.ray.body, &asks_) orelse web.Answer.text(a, 400, "a question is asked of one group");
        }
    }

    // What a page needs of the groups.
    fn answer(pool: *pages.Pool, m: *pages.Maker, a: Allocator, q: []const u8, arg: []const u8) anyerror!pages.Said {
        const v: *Views = @alignCast(@fieldParentPtr("pool", pool));
        const f = v.f;
        const p = &v.pages[m.n];
        const first = eql(u8, q, "first_members_of"); // (of a relation that each group has a copy of)
        if (first or eql(u8, q, "members_of")) {
            const of = f.groups[0..if (first) 1 else p.layout.live()];
            try f.need(m, p, of, arg, "");
            var texts: std.ArrayList([]const u8) = .empty;
            for (of) |g| try texts.append(a, p.has[g.number - 1].?.members.get(arg).?);
            return .{ .said = try std.mem.join(a, "\n", texts.items) };
        }
        if (eql(u8, q, "ask_group")) { // (I\nVALUE of key I, or that and \nVALUE of the --related-by field)
            var parts = std.mem.splitScalar(u8, arg, '\n');
            const i = std.fmt.parseInt(usize, parts.first(), 10) catch v.keys.keys.len;
            const value = parts.next() orelse "";
            const r = parts.rest();
            if (i >= v.keys.keys.len) return error.InvalidArgument;
            if (v.keys.needsRelated(i) and r.len == 0) {
                m.asked.why = try std.fmt.allocPrint(p.arena.allocator(), "with --spread, a component is asked by {s} as well as {s}", .{ v.keys.related, v.keys.keys[i].field });
                return error.Failed;
            }
            p.next = &f.groups[p.layout.one(v.keys, i, value, r)];
            return .{ .said = "" };
        }
        if (eql(u8, q, "converse")) { // (a component: ".ask ...", and an echo of until)
            const nl = std.mem.indexOfScalar(u8, arg, '\n') orelse return error.InvalidArgument;
            const rest = arg[nl + 1 ..];
            const line = rest[0 .. std.mem.indexOfScalar(u8, rest, '\n') orelse rest.len];
            const g = p.next orelse return error.InvalidArgument;
            if (!asks(line)) return error.InvalidArgument;
            p.next = null;
            try f.need(m, p, @as([*]Group, @ptrCast(g))[0..1], "", line);
            return .{ .said = try std.mem.concat(a, u8, &.{ p.has[g.number - 1].?.said.get(line).?, arg[0..nl] }) };
        }
        return .unknown;
    }

    const Needs = struct {
        of: []Group,
        layout: *const Layout,
        body: []const []const u8, // what each is asked ("": nothing)
        got: []?web.Answer,
        arenas: []std.heap.ArenaAllocator,

        fn does(x: Needs, i: usize) void {
            if (x.body[i].len == 0) return;
            x.got[i] = toOne(x.arenas[i].allocator(), &.{ .method = "POST", .path = INSIDE ++ "state", .target = "/%25group/state", .headers = &.{}, .body = x.body[i] }, &x.of[i], x.layout.epoch(x.of[i].number - 1)) catch null;
            if (x.got[i]) |*y| if (y.status == 503 and !isStale(y)) {
                x.got[i] = null; // (it can't be reached)
            };
        }
    };

    // Makes sure that a relation, or what a component says, of these groups is there. error.Failed: it can't
    // be, or not of the moment that others are.
    fn need(f: *Front, m: *pages.Maker, p: *Page, of: []Group, name: []const u8, line: []const u8) !void {
        const a = p.arena.allocator();
        const body = try a.alloc([]const u8, of.len);
        const names: []const []const u8 = if (name.len > 0) &.{name} else &.{};
        const lines: []const []const u8 = if (line.len > 0) &.{line} else &.{};
        const text = try std.fmt.allocPrint(a, "{f}", .{std.json.fmt(.{ names, lines }, .{ .emit_strings_as_arrays = false })});
        for (body, of) |*b, g| {
            const has = if (p.has[g.number - 1]) |x| (if (name.len > 0) x.members.contains(name) else x.said.contains(line)) else false;
            b.* = if (has) "" else text;
        }
        m.asked.why = "a group has gone on"; // (then the page is made again)
        try f.ask(p, of, body, false);
        if (p.moved) return error.Failed;
    }

    // Asks each group anew for all that it was asked for the page.
    fn again(f: *Front, p: *Page) !void {
        const a = p.arena.allocator();
        const body = try a.alloc([]const u8, p.has.len);
        for (body, p.has) |*b, x| b.* = if (x) |y| try std.fmt.allocPrint(a, "{f}", .{std.json.fmt(.{ y.members.keys(), y.said.keys() }, .{ .emit_strings_as_arrays = false })}) else "";
        try f.ask(p, f.groups[0..p.has.len], body, true);
    }

    fn ask(_: *Front, p: *Page, of: []Group, body: []const []const u8, anew: bool) !void {
        const a = p.arena.allocator();
        const x = Needs{ .of = of, .layout = p.layout, .body = body, .got = try a.alloc(?web.Answer, of.len), .arenas = try a.alloc(std.heap.ArenaAllocator, of.len) };
        @memset(x.got, null);
        for (x.arenas) |*y| y.* = .init(gpa);
        defer for (x.arenas) |y| y.deinit();
        var n: usize = 0;
        for (body) |b| n += @intFromBool(b.len > 0);
        if (n > 1) each(of.len, x, Needs.does) else for (0..of.len) |i| x.does(i);
        for (of, x.got, body) |*g, got, b| {
            if (b.len == 0) continue;
            const y = got orelse {
                p.gone = g;
                return error.Failed;
            };
            if (isStale(&y)) {
                p.stale = true;
                return error.Failed;
            }
            if (y.status != 200) {
                std.debug.print("group {d}: {s}", .{ g.number, y.body });
                return error.Failed;
            }
            const has = &p.has[g.number - 1];
            var rest: []const u8 = try a.dupe(u8, y.body);
            const at = cut(&rest);
            if (has.* == null or anew) has.* = .{ .at = at } else if (!eql(u8, has.*.?.at, at)) p.moved = true;
            const asked = try std.json.parseFromSliceLeaky([2][]const []const u8, a, b, .{ .allocate = .alloc_always });
            for (asked[0]) |name| try has.*.?.members.put(a, name, cut(&rest));
            for (asked[1]) |line| {
                const k = std.fmt.parseInt(usize, cut(&rest), 10) catch return error.InvalidArgument;
                const from = rest;
                for (0..k) |_| _ = cut(&rest);
                try has.*.?.said.put(a, line, from[0 .. from.len - rest.len]);
            }
        }
    }

    fn cut(rest: *[]const u8) []const u8 {
        const nl = std.mem.indexOfScalar(u8, rest.*, '\n') orelse rest.len;
        defer rest.* = rest.*[@min(nl + 1, rest.len)..];
        return rest.*[0..nl];
    }
};

extern "c" fn mkdtemp([*:0]u8) ?[*:0]u8;

const STARTING = 60_000; // ms: how long a server that starts waits for a group that others have

fn pause(ms: u32) void {
    std.Io.sleep(files.io, .fromMilliseconds(ms), .awake) catch {};
}

// Are there events in a journal that aren't split?
fn begunWhole(a: Allocator, journal: []const u8) bool {
    if (files.exists(with(a, journal, ".snapshot") catch return false)) return true; // (after an upgrade, what came before is there)
    return if (files.stat(journal)) |st| st.size > 0 else false;
}
