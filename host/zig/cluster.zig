//! Several servers with the same journal (--join; design/clusters.md): how one of them
//! begins, or joins the others, which requests it passes on, and what its program is
//! given when the copies agree (copies.zig). As host/zig/copies.zig and cluster.go, for
//! a program that isn't split.
const std = @import("std");
const files = @import("files.zig");
const web = @import("web.zig");
const Copies = @import("copies.zig").Copies;
const copies = @import("copies.zig");
const links = @import("link.zig");
const Log = copies.Log;
const Entry = copies.Entry;
const Link = links.Link;
const c = std.c;

const Allocator = std.mem.Allocator;
const gpa = std.heap.c_allocator;
const eql = std.mem.eql;
const starts = std.mem.startsWith;
const after = @import("plain.zig").after;
const clock = copies.clock;
const pause = copies.pause;

pub const FILE = "raisin-cluster"; // beside the program
const HALF = "/half"; // in FILE.copies, of one that is to have half of a group: that group
const HOLDING = 2000; // ms: how long a request waits for one that leads
const ALONE = 2_500; // ms: until a server that is the only one that its file names begins by itself, though the file has a secret
const READY = 5000; // ms: ... until another copy, that is to lead, has nearly all
const NEXT = 10; // entries: a program that lacks no more than these may lead. Requests wait while it does them, on a busy machine 20 ms each
const IN_STEP = 10; // the watch's rounds (100 ms): a program that has what was agreed this long ago is said to have nearly all. One on a busy machine is given
// what came in a batch, while more comes: it may never lack as few as NEXT, and yet keep up
const LEAP = 1 << 20; // terms, by which one that --failover has lead goes on (cluster/raft.ray)
const EVERY = 1000; // backups: more than there are servers
pub const REPLACE_AFTER = 300_000; // ms
const READING = 250; // ms: ... a page, for what counts

fn say(comptime f: []const u8, args: anytype) void {
    std.debug.print("raisin: " ++ f ++ "\n", args);
}

fn with(a: Allocator, x: []const u8, y: []const u8) ![]const u8 {
    return std.mem.concat(a, u8, &.{ x, y });
}

/// What is said of several servers when one is started, or asked.
pub const Options = struct {
    join: []const u8 = "", // HOST:PORT,...
    address: []const u8 = "", // where the others reach this one
    cluster: []const u8 = "", // the file, if not beside the program
    backups: ?u32 = null,
    replace_after: ?u32 = null, // ms, 0: never
    load: bool = false, // --load
    balance: ?u32 = null, // 0: off
    balances: ?@import("balance.zig").When = null, // --balance=now
    timeout: u32 = 300, // ms: how long one that leads may be silent
    check: u32 = 1000, // after how many lines the copies compare what they came to
    log: u32 = 10_000, // about how many entries are kept for a copy that is away
    divide: []const u8 = "", // --divide=K, or K,VALUE
    servers: bool = false,
    failover: ?[]const u8 = null, // "", or the one that is to lead no more
    accept_loss: bool = false, // only says which there are
    remove: []const u8 = "",
    // of the server in front of groups, and theirs (fronts.zig)
    fits: ?*const Fits = null,
    every: bool = false, // is each of the servers to have a copy, however many there are?
    group: u16 = 0,
    founds: bool = false, // is this group's copy the first?
    half: u16 = 0, // the group that this one is to have half of (divide.zig)
    peers: []const u8 = "", // the socket where a group is handed connections
};

/// Whether a server can be one of those that split their events so: null, or why not.
pub const Fits = struct { ask: *const fn (*const Fits, Allocator, *const About) anyerror!?[]const u8 };

const addressOf = copies.addressOf;

/// raisin-cluster: where the servers are, and the key that lets one in.
pub const File = struct {
    path: []const u8,
    join: []const []const u8 = &.{},
    key: ?links.Key = null,

    /// One that isn't there says nothing. error.Failed: why.
    pub fn read(a: Allocator, path: []const u8, why: *[]const u8) !File {
        var f = File{ .path = path };
        const text = files.read(a, path) catch |e| {
            if (e == error.FileNotFound) return f;
            why.* = try std.fmt.allocPrint(a, "{s}: {s}", .{ path, files.why(e) });
            return error.Failed;
        };
        var lines = std.mem.splitScalar(u8, text, '\n');
        var n: usize = 0;
        while (lines.next()) |all| {
            n += 1;
            const l = std.mem.trim(u8, all[0 .. std.mem.indexOfScalar(u8, all, '#') orelse all.len], " \t\r");
            if (l.len == 0) continue;
            const eq = std.mem.indexOfScalar(u8, l, '=') orelse l.len;
            const name = std.mem.trimEnd(u8, l[0..eq], " \t");
            const v = std.mem.trim(u8, l[@min(eq + 1, l.len)..], " \t");
            const wrong = if (eql(u8, name, "join")) blk: {
                f.join = addresses(a, v) catch break :blk "join: want HOST:PORT,...";
                continue;
            } else if (eql(u8, name, "secret")) blk: {
                var key: links.Key = undefined;
                const bytes = std.fmt.hexToBytes(&key, v) catch break :blk "secret: not one that raisin made";
                if (bytes.len != key.len) break :blk "secret: not one that raisin made";
                f.key = key;
                continue;
            } else "want join = HOST:PORT or secret = ...";
            why.* = try std.fmt.allocPrint(a, "{s}:{d}: {s}", .{ path, n, wrong });
            return error.Failed;
        }
        return f;
    }

    /// Gives a cluster its key, and writes the file.
    fn found(f: *File, a: Allocator) !void {
        var key: links.Key = undefined;
        files.io.random(&key);
        var was = files.read(a, f.path) catch |e| if (e == error.FileNotFound) "" else return e;
        if (was.len == 0) was = try std.fmt.allocPrint(a, "# Where the servers of this cluster are: one, or several (HOST:PORT,HOST:PORT)\njoin = {s}\n", .{try std.mem.join(a, ",", f.join)});
        const text = try std.fmt.allocPrint(a, "{s}\n\n# What lets a server in. Each has the same. Show it to nobody, and leave it as it is.\nsecret = {x}\n", .{ std.mem.trimEnd(u8, was, "\n"), &key });
        try writeSynced(a, f.path, text);
        f.key = key;
    }
};

pub fn addresses(a: Allocator, text: []const u8) ![]const []const u8 {
    var out: std.ArrayList([]const u8) = .empty;
    var all = std.mem.splitScalar(u8, text, ',');
    while (all.next()) |x| {
        const y = std.mem.trim(u8, x, " \t");
        const colon = std.mem.lastIndexOfScalar(u8, y, ':') orelse return error.InvalidArgument;
        _ = std.fmt.parseInt(u16, y[colon + 1 ..], 10) catch return error.InvalidArgument;
        if (colon == 0) return error.InvalidArgument;
        try out.append(a, y);
    }
    return out.items;
}

// Whole, or (after a crash) as it was; for this user only.
pub fn writeSynced(a: Allocator, path: []const u8, text: []const u8) !void {
    const new = try with(a, path, ".new");
    files.remove(new);
    const fd = c.open(try a.dupeSentinel(u8, new, 0), .{ .ACCMODE = .WRONLY, .CREAT = true, .TRUNC = true, .CLOEXEC = true }, @as(c.mode_t, 0o600));
    if (fd < 0) return error.InputOutput;
    defer _ = c.close(fd);
    try writeAll(fd, text);
    if (c.fsync(fd) != 0) return error.InputOutput;
    try files.rename(new, path);
    syncDir(a, std.fs.path.dirname(path) orelse ".");
}

fn writeAll(fd: c.fd_t, text: []const u8) !void {
    var rest = text;
    while (rest.len > 0) {
        const n = c.write(fd, rest.ptr, rest.len);
        if (n < 0) {
            if (c.errno(n) == .INTR) continue;
            return if (c.errno(n) == .NOSPC) error.NoSpaceLeft else error.InputOutput;
        }
        rest = rest[@intCast(n)..];
    }
}

fn syncDir(a: Allocator, path: []const u8) void {
    const fd = c.open(a.dupeSentinel(u8, path, 0) catch return, .{ .CLOEXEC = true }, @as(c.mode_t, 0));
    if (fd < 0) return;
    _ = c.fsync(fd); // (not all file systems can)
    _ = c.close(fd);
}

// ---- what servers ask each other

pub const Head = struct { status: u16, headers: []const web.Header };

pub const Question = struct {
    op: enum { about, join, remove, backups, replace_after, read, leaves, hand_over, force, lead, report, rest, split, gone, load, full, ready, balance, move, list, without, shadow, shadows, divides, divide },
    name: []const u8 = "",
    n: u32 = 0,
    text: []const u8 = "", // of a report, a move, or a division; or how the events are split, or were until now
};

pub const About = struct {
    leads: bool = false, // does the one that is asked lead?
    takes: bool = false, // ... and its program takes events?
    leader: []const u8 = "", // the address of the one that does, or ""
    plan: copies.Plan = .{ .servers = &.{}, .backups = 0, .copies = .{} },
    away: []const []const u8 = &.{},
    read: ?u64 = null, // what counted when that was asked
    keeps: bool = false, // does it only keep the journal?
    given: ?u64 = null, // up to which entry its program was given all, once that runs
    last: [2]u64 = .{ 0, 0 }, // the term and the number of the last entry that the one asked has
    split: []const u8 = "", // how the events are split, if they are
    groups: u32 = 0,
    base: u32 = 0, // ... before any was divided
    text: []const u8 = "", // what is said of the servers then, or the answer to a report
    why: []const u8 = "", // ... it isn't done
    room: ?@import("room.zig").Said = null, // of a load
    epoch: u32 = 0, // of a group: the last division that it had
    shadows: []const Shadow = &.{}, // ... and those that are to be copies of its other half
};

pub const Shadow = struct { address: []const u8, ready: bool };

const DIVIDED = "the group is divided already";

// Lengths before texts, of which there may be any bytes.
fn put(l: *Link, a: Allocator, texts: []const []const u8) !void {
    var out: std.ArrayList(u8) = .empty;
    for (texts) |t| {
        var n: [4]u8 = undefined;
        std.mem.writeInt(u32, &n, @intCast(t.len), .big);
        try out.appendSlice(a, &n);
        try out.appendSlice(a, t);
    }
    try l.write(out.items);
}

fn get(l: *Link, a: Allocator) ![]const u8 {
    var n: [4]u8 = undefined;
    try l.readExactly(&n);
    const text = try a.alloc(u8, std.mem.readInt(u32, &n, .big));
    try l.readExactly(text);
    return text;
}

/// Connections to other servers that wait for another request.
pub const Pool = struct {
    mutex: std.Io.Mutex = .init,
    idle: std.ArrayList(struct { to: []const u8, group: u16, what: copies.For, l: *Link }) = .empty,

    const Got = struct { l: *Link, used: bool };

    fn take(p: *Pool, to: []const u8, group: u16, key: links.Key, what: copies.For, fresh: bool) !Got {
        if (!fresh) {
            p.mutex.lockUncancelable(files.io);
            defer p.mutex.unlock(files.io);
            var i = p.idle.items.len;
            while (i > 0) {
                i -= 1;
                if (p.idle.items[i].what == what and p.idle.items[i].group == group and eql(u8, p.idle.items[i].to, to)) return .{ .l = p.idle.swapRemove(i).l, .used = true };
            }
        }
        const l = try gpa.create(Link);
        errdefer gpa.destroy(l);
        try copies.connectTo(l, to, key, what, group);
        return .{ .l = l, .used = false };
    }

    fn giveBack(p: *Pool, to: []const u8, group: u16, what: copies.For, l: *Link) void {
        p.mutex.lockUncancelable(files.io);
        defer p.mutex.unlock(files.io);
        if (p.idle.items.len < 256) if (gpa.dupe(u8, to)) |own| {
            if (p.idle.append(gpa, .{ .to = own, .group = group, .what = what, .l = l })) |_| return else |_| {}
        } else |_| {};
        drop(l);
    }

    fn drop(l: *Link) void {
        _ = c.close(l.fd);
        gpa.destroy(l);
    }

    // The answer to texts. taken: may the other have acted on them, though it failed?
    pub fn ask(p: *Pool, a: Allocator, to: []const u8, group: u16, key: links.Key, what: copies.For, texts: []const []const u8, answers: usize, taken: *bool) ![]const []const u8 {
        taken.* = false;
        var fresh = false;
        while (true) {
            const got = try p.take(to, group, key, what, fresh);
            copies.within(got.l.fd, 60);
            const out = blk: {
                put(got.l, a, texts) catch |e| break :blk e;
                const out = try a.alloc([]const u8, answers);
                for (out, 0..) |*o, i| o.* = get(got.l, a) catch |e| {
                    // (one that waited may have been closed long ago)
                    if (i > 0 or !got.used) taken.* = true;
                    break :blk e;
                };
                break :blk out;
            } catch |e| {
                drop(got.l);
                if (!got.used or taken.*) return e;
                fresh = true;
                continue;
            };
            p.giveBack(to, group, what, got.l);
            return out;
        }
    }
};

fn question(p: *Pool, a: Allocator, to: []const u8, key: links.Key, q: Question) !About {
    return questionTo(p, a, to, copies.own_group, key, q);
}

pub fn questionTo(p: *Pool, a: Allocator, to: []const u8, group: u16, key: links.Key, q: Question) !About {
    var taken = false;
    const got = try p.ask(a, to, group, key, .ask, &.{try std.fmt.allocPrint(a, "{f}", .{std.json.fmt(q, .{})})}, 1, &taken);
    return std.json.parseFromSliceLeaky(About, a, got[0], .{ .ignore_unknown_fields = true });
}

/// Asks the one that leads, whom one of the servers at `at` knows, until it answers: null: not in ms.
fn askLeader(p: *Pool, a: Allocator, at: []const []const u8, key: links.Key, q: Question, ms: i64, other: *bool) !?About {
    const until = clock() + ms;
    while (true) {
        for (at) |first| {
            var to = first;
            for (0..3) |_| {
                const x = question(p, a, to, key, q) catch |e| {
                    if (e == error.OtherSecret) other.* = true;
                    break;
                };
                other.* = false;
                if (x.leads) return x;
                if (x.leader.len == 0) break;
                to = x.leader;
            }
        }
        if (clock() >= until) return null;
        pause(100);
    }
}

/// raisin serve --servers, --remove: the exit status.
pub fn command(a: Allocator, o: Options, program: []const u8, journal: []const u8) !i32 {
    var why: []const u8 = "";
    const f = File.read(a, try fileOf(a, o, program), &why) catch |e| {
        if (e != error.Failed) return e;
        say("{s}", .{why});
        return 1;
    };
    var at = if (o.join.len > 0) try addresses(a, o.join) else f.join;
    // (the one beside which this is run knows the others)
    for ([_][]const u8{ ".copies/id", ".servers.copies/id" }) |ext| if (files.read(a, try with(a, journal, ext))) |id| {
        const own = addressOf(std.mem.trim(u8, id, " \n"));
        if (!isIn(at, own)) at = try std.mem.concat(a, []const u8, &.{ at, &.{own} });
    } else |_| {};
    if (o.failover) |from| {
        if (f.key) |key| if (try inGroups(a, at, key)) |x| return failoverAll(a, at, f, from, o.accept_loss, x);
        return failover(a, at, f, from, o.accept_loss);
    }
    if (at.len == 0 or f.key == null) {
        say("{s}: there is none, or it says too little: it is made when the first server is started, with --join=HOST:PORT", .{f.path});
        return 1;
    }
    var pool = Pool{};
    var other = false;
    const q: Question = if (o.remove.len > 0) .{ .op = .remove, .name = o.remove } else .{ .op = .about, .text = "servers" };
    var x = try askLeader(&pool, a, at, f.key.?, q, 10_000, &other) orelse {
        if (other) say("{s}: it has another secret than the servers", .{f.path}) else {
            // (one of them may know who they were)
            for (at) |to| {
                const y = question(&pool, a, to, f.key.?, .{ .op = .about }) catch continue;
                files.put(1, "no server leads\n");
                try list(a, y, true);
                if (o.remove.len > 0) say("--remove={s}: if that one led, have the backup lead first (--failover)", .{o.remove});
                return 1;
            }
            say("none of the servers can be reached: {s}", .{try std.mem.join(a, ", ", at)});
        }
        return 1;
    };
    if (o.load) return loadOf(a, &pool, f.key.?, x);
    if (o.divide.len > 0) return divideNow(a, &pool, at, f.key.?, x, o.divide);
    if (o.balances) |when| return @import("balance.zig").run(a, &pool, f.key.?, x, when);
    if (o.remove.len > 0) {
        // (if it is away since a moment ago, others may be about to lead its groups)
        const soon = clock() + 5000;
        while (x.why.len > 0 and std.mem.find(u8, x.why, "nobody leads") != null and clock() < soon) {
            pause(200);
            x = try askLeader(&pool, a, at, f.key.?, q, 5_000, &other) orelse continue;
        }
        if (x.why.len > 0) {
            say("--remove={s}: {s}", .{ o.remove, x.why });
            return 1;
        }
        const until = clock() + @as(i64, if (x.split.len > 0) 300_000 else 20_000);
        while (isIn(x.plan.servers, o.remove) or isIn(x.plan.copies.map.keys(), o.remove)) {
            if (clock() > until) {
                say("--remove: the servers haven't agreed on it (is it the only one, or are too few there?)", .{});
                return 1;
            }
            pause(100);
            x = try askLeader(&pool, a, at, f.key.?, q, 10_000, &other) orelse continue;
        }
        var rest: std.ArrayList([]const u8) = .empty;
        for (x.plan.servers) |s| try rest.append(a, addressOf(s));
        files.put(1, try std.fmt.allocPrint(a, "{s} is removed: {s} {s}\n", .{ o.remove, try std.mem.join(a, ", ", rest.items), if (x.split.len > 0) "have its groups" else "go on" }));
        return 0;
    }
    if (x.text.len > 0) files.put(1, x.text) else try list(a, x, false);
    return 0;
}

// raisin serve --divide=K[,VALUE]: has the servers divide a group, and waits until it is.
fn divideNow(a: Allocator, pool: *Pool, at: []const []const u8, key: links.Key, x: About, what: []const u8) !i32 {
    const comma = std.mem.indexOfScalar(u8, what, ',') orelse what.len;
    const k = try std.fmt.parseInt(u32, what[0..comma], 10);
    if (x.split.len == 0) {
        say("the servers have no --independent-by, so nothing says what a half would be", .{});
        return 1;
    }
    var other = false;
    const y = try askLeader(pool, a, at, key, .{ .op = .divide, .n = k, .text = try std.fmt.allocPrint(a, "{f}", .{std.json.fmt(.{ .only = what[@min(comma + 1, what.len)..] }, .{})}) }, 10_000, &other) orelse {
        say("no server leads the others", .{});
        return 1;
    };
    if (y.why.len > 0) {
        say("{s}", .{y.why});
        return 1;
    }
    const n = y.groups;
    var rows = std.mem.tokenizeScalar(u8, y.text, ' ');
    if (rows.next()) |go| if (rows.next()) |stay| files.put(1, try std.fmt.allocPrint(a, "group {d} is to be divided: about {s} of its rows go to group {d}, and {s} stay\n", .{ k, go, n, stay }));
    var said: []const u8 = "";
    while (true) : (pause(200)) {
        const z = try askLeader(pool, a, at, key, .{ .op = .list }, 30_000, &other) orelse {
            say("group {d} is being divided, but nobody says how far that is: --servers does", .{k});
            return 1;
        };
        const l = try std.json.parseFromSliceLeaky(@import("fronts.zig").List, a, z.text, .{ .ignore_unknown_fields = true });
        const d = for (l.divisions) |d| {
            if (d.new == n and d.of == k) break d;
        } else {
            say("{s}", .{l.undivided});
            return 1;
        };
        if (d.done) {
            files.put(1, try std.fmt.allocPrint(a, "group {d} is divided: group {d} has the other half\n", .{ k, n }));
            return 0;
        }
        const text = if (l.groups[n - 1].founded) try std.fmt.allocPrint(a, "group {d} follows group {d}, and its backups come\n", .{ n, k }) else try std.fmt.allocPrint(a, "group {d} gets what group {d} has\n", .{ n, k });
        if (!eql(u8, text, said)) files.put(1, text);
        said = text;
    }
}

// raisin serve --load, of several servers. x: what the one that leads them said.
fn loadOf(a: Allocator, pool: *Pool, key: links.Key, x: About) !i32 {
    const all = try loadsOf(a, pool, key, x);
    var backups = x.plan.backups;
    var about = try std.fmt.allocPrint(a, "{d} servers", .{x.plan.servers.len});
    if (x.split.len > 0) {
        about = try std.fmt.allocPrint(a, "{s}, {s}, {d} groups", .{ about, try @import("keys.zig").optionsOf(a, x.split), x.groups });
        // (--servers says it)
        if (std.mem.indexOf(u8, x.text, "--backups=")) |i| {
            var it = std.mem.tokenizeAny(u8, x.text[i + "--backups=".len ..], " \n");
            backups = std.fmt.parseInt(u32, it.next() orelse "", 10) catch backups;
        }
    }
    const state = @import("balance.zig").stateOf(a, pool, key, x) catch "null";
    return @import("load.zig").report(a, all.sources, try std.fmt.allocPrint(a, "{s}, --backups={d}", .{ about, backups }), all.gone, state, all.rooms);
}

/// What the servers noted, and what each has left, as load/ wants them; and those that can't be asked.
pub fn loadsOf(a: Allocator, pool: *Pool, key: links.Key, x: About) !struct { sources: []const u8, rooms: []const u8, gone: []const []const u8 } {
    var sources: std.ArrayList(u8) = .empty;
    var rooms: std.ArrayList(u8) = .empty;
    var gone: std.ArrayList([]const u8) = .empty;
    for (x.plan.servers) |s| {
        const to = addressOf(s);
        const got = question(pool, a, to, key, .{ .op = .load }) catch {
            try gone.append(a, to);
            continue;
        };
        try sources.print(a, "{s}{{\"server\":{f},\"lines\":{s}}}", .{ if (sources.items.len > 0) "," else "[", std.json.fmt(to, .{}), if (got.text.len > 0) got.text else "[]" });
        if (got.room) |r| try rooms.print(a, "{s}{f}:{f}", .{ if (rooms.items.len > 0) "," else "{", std.json.fmt(to, .{}), std.json.fmt(r, .{}) });
    }
    try sources.appendSlice(a, if (sources.items.len > 0) "]" else "[]");
    try rooms.appendSlice(a, if (rooms.items.len > 0) "}" else "{}");
    return .{ .sources = sources.items, .rooms = rooms.items, .gone = gone.items };
}

// What the servers say of groups, if they have any.
fn inGroups(a: Allocator, at: []const []const u8, key: links.Key) !?About {
    var pool = Pool{};
    for (at) |to| {
        const x = question(&pool, a, to, key, .{ .op = .about }) catch continue;
        return if (x.split.len > 0) x else null;
    }
    return null;
}

// ... of the servers of groups: the list of the servers first, and then each group.
fn failoverAll(a: Allocator, given: []const []const u8, f: File, from: []const u8, accept_loss: bool, x: About) !i32 {
    var pool = Pool{};
    var other = false;
    const key = f.key.?;
    var at: std.ArrayList([]const u8) = .empty;
    try at.appendSlice(a, given);
    for (x.plan.servers) |s| if (!isIn(at.items, addressOf(s))) try at.append(a, addressOf(s));
    var moved: usize = 0;
    // One that is there: it is to lead nothing, until it is started again.
    if (from.len > 0) if (question(&pool, a, from, key, .{ .op = .about })) |_| {
        if (try askLeader(&pool, a, at.items, key, .{ .op = .about }, 3_000, &other)) |y| if (eql(u8, y.leader, from)) if (try failover(a, at.items, f, from, accept_loss) != 0) return 1;
        const y = try askLeader(&pool, a, at.items, key, .{ .op = .rest, .name = from }, 5_000, &other) orelse {
            say("--failover: no server leads the others", .{});
            return 1;
        };
        if (y.why.len > 0) {
            say("--failover: {s}", .{y.why});
            return 1;
        }
        const until = clock() + 60_000;
        while (clock() < until) : (pause(200)) {
            const z = try askLeader(&pool, a, at.items, key, .{ .op = .about, .text = "servers" }, 5_000, &other) orelse continue;
            const none = try std.fmt.allocPrint(a, "\n{s}  leads -", .{from});
            if (std.mem.indexOf(u8, z.text, none) == null) continue;
            files.put(1, try std.fmt.allocPrint(a, "{s} leads nothing now, until it is started again. Nothing is lost.\n", .{from}));
            return 0;
        }
        say("--failover: {s} still leads some groups: is another copy there that has all? (--servers says)", .{from});
        return 1;
    } else |_| {};
    for (0..x.groups + 1) |k| {
        copies.own_group = @intCast(k);
        defer copies.own_group = 0;
        if (try askLeader(&pool, a, at.items, key, .{ .op = .about }, 3_000, &other) != null) continue;
        if (k > 0) say("group {d}:", .{k});
        if (try failover(a, at.items, f, "", accept_loss) != 0) return 1;
        moved += 1;
    }
    if (moved == 0) say("--failover: each group has a server that leads it: --failover=HOST:PORT has others take that one's place", .{});
    return @intFromBool(moved == 0);
}

// Has another copy lead: in place of the one at `from`, or, as none leads, though the others can't
// agree to it.
fn failover(a: Allocator, at: []const []const u8, f: File, from: []const u8, accept_loss: bool) !i32 {
    const key = f.key orelse {
        say("{s} has no secret", .{f.path});
        return 1;
    };
    var pool = Pool{};
    var other = false;
    if (try askLeader(&pool, a, at, key, .{ .op = .about }, 3_000, &other)) |x| {
        if (from.len == 0 or !eql(u8, from, x.leader)) {
            say("--failover: {s} leads{s}", .{ x.leader, if (from.len == 0) try std.fmt.allocPrint(a, ", and is there: --failover={s} has another take its place", .{x.leader}) else "" });
            return if (from.len == 0) 1 else 0;
        }
        const until = clock() + 10_000;
        _ = question(&pool, a, x.leader, key, .{ .op = .hand_over }) catch {};
        while (clock() < until) : (pause(50)) {
            const y = try askLeader(&pool, a, at, key, .{ .op = .about }, 3_000, &other) orelse continue;
            if (eql(u8, y.leader, from)) break;
            files.put(1, try std.fmt.allocPrint(a, "{s} leads now. Nothing is lost.\n", .{y.leader}));
            return 0;
        }
        say("--failover: {s} still leads: is another copy there that has all? (--servers says)", .{from});
        return 1;
    }
    if (other) {
        say("{s}: it has another secret than the servers", .{f.path});
        return 1;
    }
    // (those that the file names, and those that they know)
    var asked: std.StringArrayHashMapUnmanaged(?About) = .empty;
    for (at) |x| try asked.put(a, x, null);
    var i: usize = 0;
    while (i < asked.count()) : (i += 1) {
        const x = question(&pool, a, asked.keys()[i], key, .{ .op = .about }) catch continue;
        asked.values()[i] = x;
        for (x.plan.servers) |s| if (!asked.contains(addressOf(s))) try asked.put(a, addressOf(s), null);
    }
    var best: usize = asked.count();
    for (asked.values(), 0..) |v, n| if (v) |x| if (isIn(x.plan.copies.map.keys(), asked.keys()[n])) {
        const y = if (best < asked.count()) asked.values()[best].? else About{};
        if (x.last[0] > y.last[0] or x.last[0] == y.last[0] and x.last[1] > y.last[1] or best == asked.count()) best = n;
    };
    if (best == asked.count()) {
        say("--failover: no server that can be reached has a copy: start one of them", .{});
        return 1;
    }
    const to = asked.keys()[best];
    var gone: std.ArrayList([]const u8) = .empty;
    var had = true;
    for (asked.values()[best].?.plan.copies.map.keys(), asked.values()[best].?.plan.copies.map.values()) |name, is| {
        if (eql(u8, addressOf(name), to)) had = is != .hears else if (asked.get(addressOf(name)) orelse null == null) try gone.append(a, addressOf(name));
    }
    if (!accept_loss) {
        say("--failover: {s} can lead. {s} can't be asked, and may have answered what {s} doesn't have{s}. If {s} is still running, stop it first, as it may go on by itself. --failover --accept-loss has {s} lead all the same; what only the others have is put in their JOURNAL.unconfirmed when they are back", .{ to, try std.mem.join(a, ", ", gone.items), to, if (had) "" else ", which was behind when it was last heard of", if (gone.items.len == 1) "that one" else "any of those", to });
        return 1;
    }
    _ = question(&pool, a, to, key, .{ .op = .force }) catch |e| {
        say("--failover: {s}: {s}", .{ to, files.why(e) });
        return 1;
    };
    const until = clock() + 30_000;
    while (clock() < until) : (pause(50)) {
        const y = question(&pool, a, to, key, .{ .op = .about }) catch continue;
        if (!y.leads) continue;
        files.put(1, try std.fmt.allocPrint(a, "{s} leads now\n", .{to}));
        return 0;
    }
    say("--failover: {s} doesn't lead after 30 s: see what it says", .{to});
    return 1;
}

fn isIn(names: []const []const u8, address: []const u8) bool {
    for (names) |n| if (eql(u8, addressOf(n), address)) return true;
    return false;
}

fn isAmong(all: []const []const u8, name: []const u8) bool {
    for (all) |x| if (eql(u8, x, name)) return true;
    return false;
}

fn list(a: Allocator, x: About, lost: bool) !void {
    var out: std.ArrayList(u8) = .empty;
    const n = x.plan.servers.len;
    try out.print(a, "{d} server{s}", .{ n, if (n == 1) "" else "s" });
    if (x.plan.backups != EVERY) try out.print(a, ", --backups={d}", .{x.plan.backups}); // (it is of the list of the groups)
    try out.append(a, '\n');
    for (x.plan.servers) |s| {
        const does = if (eql(u8, addressOf(s), x.leader)) "leads" else if (x.plan.copies.map.get(s)) |is| (if (isAmong(x.plan.keeps, s)) (if (is != .hears) "keeps the journal" else "keeps the journal: on the way") else if (is != .hears) "backs up" else "backs up: on the way") else "has no copy";
        const away = for (x.away) |w| {
            if (eql(u8, w, s)) break true;
        } else false;
        try out.print(a, "{s}  {s}{s}\n", .{ addressOf(s), does, if (away and !lost) "  (away)" else "" });
    }
    files.put(1, out.items);
}

pub fn fileOf(a: Allocator, o: Options, program: []const u8) ![]const u8 {
    if (o.cluster.len > 0) return o.cluster;
    return std.fs.path.join(a, &.{ std.fs.path.dirname(program) orelse ".", FILE });
}

/// Is there --join, or raisin-cluster? error.Failed: what is wrong with that.
pub fn several(a: Allocator, o: Options, program: []const u8, why: *[]const u8) !bool {
    const path = try fileOf(a, o, program);
    if (files.exists(path)) {
        _ = try File.read(a, path, why);
        return true;
    }
    if (o.join.len > 0) return true;
    if (o.group > 0 or (o.address.len == 0 and o.cluster.len == 0 and o.backups == null and o.replace_after == null)) return false;
    why.* = try std.fmt.allocPrint(a, "{s} is for several servers: give --join, or copy {s} from one that is there", .{ if (o.address.len > 0) "--address" else if (o.cluster.len > 0) "--cluster" else if (o.backups != null) "--backups" else "--replace-after", path });
    return error.Failed;
}

/// Is it known where other servers are?
pub fn knows(a: Allocator, o: Options, program: []const u8) !bool {
    return o.join.len > 0 or files.exists(try fileOf(a, o, program));
}

// ---- the journal of one that joins

// from: how much of it the one that gets it has already, which comes before what is sent.
const Sent = struct { ext: []const u8, size: u64, from: u64 = 0 };

// A file that this copy has already: of one that only gets longer, the hash of its end.
const Had = struct { ext: []const u8, size: u64, hash: u64 };

fn grows(ext: []const u8) bool {
    return ext.len == 0 or eql(u8, ext, ".times") or std.ascii.isDigit(ext[ext.len - 1]) and std.mem.indexOfScalar(u8, ext, '/') == null or std.mem.endsWith(u8, ext, "/sent");
}

const END = 1 << 16;

// The hash of a file's first size bytes, or of the end of these.
fn hashOf(a: Allocator, fd: c.fd_t, ext: []const u8, size: u64) !u64 {
    const buf = try a.alloc(u8, 1 << 20);
    defer a.free(buf);
    var h: std.hash.XxHash64 = .init(0);
    var at = if (grows(ext)) size -| END else 0;
    while (at < size) {
        const n = c.pread(fd, buf.ptr, @intCast(@min(buf.len, size - at)), @intCast(at));
        if (n <= 0) return error.InputOutput;
        h.update(buf[0..@intCast(n)]);
        at += @intCast(n);
    }
    return h.final();
}

// All that is there of the journal at this copy.
fn hadOf(a: Allocator, journal: []const u8) ![]const Had {
    var out: std.ArrayList(Had) = .empty;
    for (try beside(a, journal)) |ext| {
        const path = try with(a, journal, ext);
        const fd = c.open(try a.dupeSentinel(u8, path, 0), .{ .CLOEXEC = true }, @as(c.mode_t, 0));
        if (fd < 0) continue;
        defer _ = c.close(fd);
        const size = (files.stat(path) orelse continue).size;
        if (size > 0) try out.append(a, .{ .ext = ext, .size = size, .hash = try hashOf(a, fd, ext, size) });
    }
    return out.items;
}
const Header = struct { epoch: u32 = 0, n: u64 = 0, term: u64 = 0, at: u64 = 0, plan: []const u8 = "", id: []const u8 = "", files: []const Sent = &.{} };

/// The journal's files as they are now, open: whoever has them can send them while the program goes on.
pub const Pack = struct {
    header: Header,
    fds: []const c.fd_t,

    // By the program's thread, when all that the program was given is in the journal. a: for as long as the pack.
    fn make(a: Allocator, journal: []const u8, header: Header) !Pack {
        var x = Pack{ .header = header, .fds = &.{} };
        var all: std.ArrayList(Sent) = .empty;
        var fds: std.ArrayList(c.fd_t) = .empty;
        errdefer for (fds.items) |fd| {
            _ = c.close(fd);
        };
        for (try beside(a, journal)) |ext| {
            const fd = c.open(try a.dupeSentinel(u8, try with(a, journal, ext), 0), .{ .CLOEXEC = true }, @as(c.mode_t, 0));
            if (fd < 0) continue;
            try fds.append(a, fd);
            const st = files.stat(try with(a, journal, ext)) orelse continue;
            try all.append(a, .{ .ext = ext, .size = st.size });
        }
        x.header.files = all.items;
        x.fds = fds.items;
        return x;
    }

    // had: what the one that gets it has, which isn't sent again.
    fn send(x: *Pack, a: Allocator, l: *Link, had: []const Had) !void {
        defer for (x.fds) |fd| {
            _ = c.close(fd);
        };
        const all = try a.dupe(Sent, x.header.files);
        x.header.files = all;
        for (all, x.fds) |*f, fd| for (had) |h| {
            if (!eql(u8, h.ext, f.ext) or h.size > f.size or h.size < f.size and !grows(f.ext)) continue;
            if (try hashOf(a, fd, f.ext, h.size) == h.hash) f.from = h.size;
        };
        try put(l, a, &.{try std.fmt.allocPrint(a, "{f}", .{std.json.fmt(x.header, .{})})});
        const buf = try a.alloc(u8, 1 << 20);
        for (x.fds, x.header.files) |fd, f| {
            var left = f.size - f.from;
            if (c.lseek(fd, @intCast(f.from), c.SEEK.SET) < 0) return error.InputOutput;
            while (left > 0) {
                const n = c.read(fd, buf.ptr, @min(buf.len, left));
                if (n <= 0) return error.InputOutput;
                try l.write(buf[0..@intCast(n)]);
                left -= @intCast(n);
            }
        }
    }
};

// What belongs to a journal, by what comes after its name: what another copy needs to go on from it.
fn beside(a: Allocator, journal: []const u8) ![]const []const u8 {
    const dir = std.fs.path.dirname(journal) orelse ".";
    const name = std.fs.path.basename(journal);
    var out: std.ArrayList([]const u8) = .empty;
    for (try files.list(a, dir)) |f| {
        const ext = if (eql(u8, f.name, name)) "" else after(f.name, name) orelse continue;
        const is_number = ext.len > 1 and ext[0] == '.' and for (ext[1..]) |b| {
            if (!std.ascii.isDigit(b)) break false;
        } else true;
        const known = for ([_][]const u8{ "", ".snapshot", ".times", ".state", ".calls" }) |k| {
            if (eql(u8, ext, k)) break true;
        } else is_number;
        if (known) try out.append(a, ext);
        if (eql(u8, ext, ".releases")) try under(a, journal, ext, &out);
    }
    return out.items;
}

fn under(a: Allocator, journal: []const u8, ext: []const u8, out: *std.ArrayList([]const u8)) !void {
    for (files.list(a, try with(a, journal, ext)) catch return) |f| {
        const own = try std.fmt.allocPrint(a, "{s}/{s}", .{ ext, f.name });
        // (which process runs it here, and where that is asked)
        if (eql(u8, own, ".releases/running") or eql(u8, own, ".releases/server")) continue;
        if (f.kind == .directory) try under(a, journal, own, out) else if (f.kind == .file) try out.append(a, own);
    }
}

/// Puts a journal where nothing reads it: where that is, or null if there is none.
pub fn aside(a: Allocator, journal: []const u8) !?[]const u8 {
    const all = try beside(a, journal);
    if (all.len == 0) return null;
    const left = try with(a, journal, ".left");
    try removeAll(a, left);
    try makeDir(a, left);
    const name = std.fs.path.basename(journal);
    for (all) |ext| if (std.mem.indexOfScalar(u8, ext, '/') == null) try files.rename(try with(a, journal, ext), try std.fmt.allocPrint(a, "{s}/{s}{s}", .{ left, name, ext }));
    const releases = try with(a, journal, ".releases");
    if (files.exists(releases)) try files.rename(releases, try std.fmt.allocPrint(a, "{s}/{s}.releases", .{ left, name }));
    return left;
}

// Those that an adoption leaves as they are: this copy's calls, and the events from before other switches.
fn stays(ext: []const u8) bool {
    return eql(u8, ext, ".calls") or starts(u8, ext, ".releases/events-");
}

// What a Pack sends, in a new directory: 0, 1, ... and which file each is.
fn receive(a: Allocator, l: *Link, h: Header, dir: []const u8) !void {
    try removeAll(a, dir);
    try makeDir(a, dir);
    const buf = try a.alloc(u8, 1 << 20);
    for (h.files, 0..) |f, i| {
        const fd = c.open(try a.dupeSentinel(u8, try std.fmt.allocPrint(a, "{s}/{d}", .{ dir, i }), 0), .{ .ACCMODE = .WRONLY, .CREAT = true, .TRUNC = true, .CLOEXEC = true }, @as(c.mode_t, 0o600));
        if (fd < 0) return error.InputOutput;
        defer _ = c.close(fd);
        var left = f.size - f.from;
        while (left > 0) {
            const n = try l.read(buf[0..@min(buf.len, left)]);
            try writeAll(fd, buf[0..n]);
            left -= n;
        }
        if (c.fsync(fd) != 0) return error.InputOutput;
    }
    try writeSynced(a, try with(a, dir, "/files"), try std.fmt.allocPrint(a, "{f}", .{std.json.fmt(h.files, .{})}));
}

// Gets the journal of the server at `from`, for this copy to go on from, in place of what is
// here. l, if this copy has a log: whom it voted for stays.
fn fetch(a: Allocator, k: *Cluster, from: []const u8, was: ?*const Log) !void {
    const incoming = try with(a, k.dir, "/incoming");
    const h = try sentBy(a, k, from, if (was == null or k.unlike) &.{} else try hadOf(a, k.journal), incoming);
    if (k.o.half > 0 and h.epoch >= k.o.group) return error.Divided;
    const log = try Log.create(try with(a, incoming, "/log"), .{ .n = h.n, .term = h.term, .at = h.at, .members = h.plan });
    if (was) |x| if (x.term > h.term) {
        try log.votes(x.term, x.vote);
        try log.sync();
    };
    log.close();
    try files.rename(incoming, try with(a, k.dir, "/whole"));
    syncDir(a, k.dir);
    try install(a, k);
}

// Has that server send its journal: to the directory `to`, but for what is here already.
fn sentBy(a: Allocator, k: *Cluster, from: []const u8, had: []const Had, to: []const u8) !Header {
    const l = try gpa.create(Link);
    defer gpa.destroy(l);
    try copies.connect(l, from, k.key, .files);
    defer _ = c.close(l.fd);
    copies.within(l.fd, 60);
    try put(l, a, &.{try std.fmt.allocPrint(a, "{f}", .{std.json.fmt(had, .{})})});
    const h = try std.json.parseFromSliceLeaky(Header, a, try get(l, a), .{});
    try receive(a, l, h, to);
    return h;
}

// Puts what came in place of what is here; again, if that was cut short.
fn install(a: Allocator, k: *Cluster) !void {
    const whole = try with(a, k.dir, "/whole");
    const text = files.read(a, try with(a, whole, "/files")) catch |e| return if (e == error.FileNotFound) {} else e;
    const all = try std.json.parseFromSliceLeaky([]const Sent, a, text, .{});
    const adopted = try with(a, whole, "/" ++ ADOPTED);
    const adopts = files.exists(adopted) or !files.exists(try with(a, whole, "/log")) and files.exists(try with(a, k.dir, "/" ++ ADOPTED));
    for (try beside(a, k.journal)) |ext| {
        if (stays(ext) and (adopts or !eql(u8, ext, ".calls"))) continue;
        for (all, 0..) |f, i| {
            // (it may be there by now, or what is there stays its beginning)
            if (eql(u8, f.ext, ext) and (f.from > 0 or !files.exists(try std.fmt.allocPrint(a, "{s}/{d}", .{ whole, i })))) break;
        } else files.remove(try with(a, k.journal, ext));
    }
    for (all, 0..) |f, i| {
        const path = try with(a, k.journal, f.ext);
        if (std.mem.indexOfScalar(u8, f.ext, '/') != null) try makeDir(a, std.fs.path.dirname(path).?);
        const from = try std.fmt.allocPrint(a, "{s}/{d}", .{ whole, i });
        if (!files.exists(from)) continue;
        if (f.from == 0) {
            try files.rename(from, path);
            continue;
        }
        if (f.size > f.from) try goesAfter(a, path, f.from, from);
        files.remove(from);
    }
    const log = try with(a, whole, "/log");
    if (files.exists(adopted)) try files.rename(adopted, try with(a, k.dir, "/" ++ ADOPTED));
    if (files.exists(log)) {
        files.remove(try with(a, k.dir, "/" ++ ADOPTED));
        try files.rename(log, try with(a, k.dir, "/log"));
    }
    syncDir(a, std.fs.path.dirname(k.journal) orelse ".");
    syncDir(a, k.dir);
    try removeAll(a, whole);
}

// The bytes of a file come after the first at of another.
fn goesAfter(a: Allocator, path: []const u8, at: u64, from: []const u8) !void {
    const fd = c.open(try a.dupeSentinel(u8, path, 0), .{ .ACCMODE = .WRONLY, .CLOEXEC = true }, @as(c.mode_t, 0));
    if (fd < 0) return error.InputOutput;
    defer _ = c.close(fd);
    const in = c.open(try a.dupeSentinel(u8, from, 0), .{ .CLOEXEC = true }, @as(c.mode_t, 0));
    if (in < 0) return error.InputOutput;
    defer _ = c.close(in);
    if (c.ftruncate(fd, @intCast(at)) != 0 or c.lseek(fd, @intCast(at), c.SEEK.SET) < 0) return error.InputOutput;
    const buf = try a.alloc(u8, 1 << 20);
    while (true) {
        const n = c.read(in, buf.ptr, buf.len);
        if (n < 0) return error.InputOutput;
        if (n == 0) break;
        try writeAll(fd, buf[0..@intCast(n)]);
    }
    if (c.fsync(fd) != 0) return error.InputOutput;
}

fn makeDir(a: Allocator, path: []const u8) !void {
    if (files.exists(path)) return;
    if (std.fs.path.dirname(path)) |up| try makeDir(a, up);
    if (c.mkdir(try a.dupeSentinel(u8, path, 0), 0o700) != 0 and !files.exists(path)) return error.InputOutput;
}

pub fn removeAll(a: Allocator, path: []const u8) !void {
    const st = files.stat(path) orelse return;
    if (st.kind == .directory) {
        for (try files.list(a, path)) |f| try removeAll(a, try std.fmt.allocPrint(a, "{s}/{s}", .{ path, f.name }));
        if (c.rmdir(try a.dupeSentinel(u8, path, 0)) != 0) return error.InputOutput;
    } else files.remove(path);
}

// Where the journal is in the log: the last entry whose lines it has, as only the log is
// synced for each. What the journal has in place of the log's lines is cut off.
fn fit(a: Allocator, log: *const Log, journal: []const u8, cut: *bool) !u64 {
    const text = files.read(a, journal) catch |e| if (e == error.FileNotFound) "" else return e;
    if (text.len < log.base.at) return error.Shorter;
    var at: usize = @intCast(log.base.at);
    var n = log.base.n;
    for (log.entries.items, n + 1..) |e, k| {
        if (e.kind == .adopt) break;
        if (e.kind != .line) continue;
        const rest = text[at..];
        if (rest.len <= e.text.len or !starts(u8, rest, e.text) or rest[e.text.len] != '\n') break;
        at += e.text.len + 1;
        n = k; // (what is noted after the last one is noted again)
    }
    cut.* = at < text.len;
    if (cut.*) try files.cut(journal, at);
    return n;
}

// Which entry the journal began with that was adopted last: the log isn't to have those up to there.
const ADOPTED = "adopted";
const Adopted = struct { n: u64, term: u64, at: u64, plan: []const u8 };

// What the others are sent before all adopt it.
const Staging = struct {
    k: *Cluster,
    users: std.atomic.Value(u32),
    arena: std.heap.ArenaAllocator = .init(gpa), // of the one who made it
    to: []To = &.{},

    const To = struct {
        s: *Staging,
        name: []const u8,
        is: copies.Is,
        pack: Pack,
        why: []const u8 = "",
        state: std.atomic.Value(enum(u8) { sending, has, failed }) = .init(.sending),

        fn answered(t: *To, a: Allocator) ![]const u8 {
            const l = try a.create(Link);
            try copies.connect(l, addressOf(t.name), t.s.k.key, .stage);
            defer _ = c.close(l.fd);
            copies.within(l.fd, 60);
            try t.pack.send(a, l, &.{});
            return get(l, a);
        }
    };

    fn leave(s: *Staging) void {
        if (s.users.fetchSub(1, .acq_rel) != 1) return;
        s.arena.deinit();
        gpa.destroy(s);
    }

    fn send(t: *To) void {
        defer t.s.leave();
        var arena: std.heap.ArenaAllocator = .init(gpa);
        defer arena.deinit();
        const why = t.answered(arena.allocator()) catch |e| files.why(e);
        t.why = t.s.k.a.dupe(u8, why) catch "no memory";
        t.state.store(if (why.len == 0) .has else .failed, .release);
    }
};

// ---- this server

/// What serve.zig is told: all by other threads than the program's, for it to do.
pub const Work = struct {
    changed: *const fn (*Work) void, // to call follow
    pack: *const fn (*Work, *Packing) void, // to call packs
    dies: *const fn (*Work, []const u8) void,
    page: *const fn (*Work, Allocator, *const web.Request) anyerror!?web.Answer, // that another server passes on; null: this one doesn't lead
    removed: *const fn (*Work) void, // from the servers
    spare: *const fn (*Work) void, // it is to have no copy any more
    hands: *const fn (*Work) void, // to have another lead, and wait for that
    // of a group: whether it can be divided as that says (Split, as JSON), or, really, that it is; and how the events are split now
    divides: ?*const fn (*Work, Allocator, []const u8, bool) anyerror!Halves = null,
    splits: ?*const fn (*Work, []const u8) void = null,
    // of the server in front of groups:
    asked: ?*const fn (*Work, Allocator, Question, *About) anyerror!bool = null, // whether that answers it
    // of others: what is noted of how they do (load.zig)
    noted: ?*const fn (*Work, Allocator) anyerror![]const u8 = null,
    calls: ?*const fn (*Work, *Link) void = null, // clients' gRPC requests that another front passes on
    group: ?*const fn (*Work, u16, c.fd_t) void = null, // a connection for one of them
};

/// text: about how many rows go, and how many stay; why: it can't be.
pub const Halves = struct { text: []const u8 = "", why: []const u8 = "", elsewhere: bool = false };

pub const Packing = struct { a: Allocator, pack: ?Pack = null, done: std.Io.Event = .unset };

pub const Cluster = struct {
    a: Allocator,
    o: Options,
    file: File,
    key: links.Key,
    name: []const u8, // in the plan: address#ID
    address: []const u8,
    journal: []const u8,
    dir: []const u8, // FILE.copies
    secret: []const u8 = "", // the file that sessions are signed with
    root: []const u8, // raisin's
    work: *Work,
    fd: c.fd_t = -1,
    copies: ?*Copies = null,
    room: ?*@import("room.zig").Room = null, // the server's
    tells: Copies.Tells = .{ .changed = changed, .behind = behind, .dies = dies, .other = other },
    pool: Pool = .{},
    passer: ?*@import("pass.zig").Passer = null,
    why: []const u8 = "", // of error.Failed
    /// Does the program take events now?
    leads: std.atomic.Value(bool) = .init(false),
    handing: std.atomic.Value(bool) = .init(false),
    /// Up to which entry the program was given all.
    given: std.atomic.Value(u64) = .init(0),
    listens: std.atomic.Value(bool) = .init(false), // does it wait for any other server?
    speaks: std.atomic.Value(bool) = .init(false), // ... which one did: from
    lacks: std.atomic.Value(bool) = .init(false), // is it to get another's journal?
    from: []const u8 = "", // whose
    unlike: bool = false, // ... as it went on without what this one has
    other_secret: bool = false,
    asked: std.atomic.Value(u32) = .init(0), // such requests as passBack's, passed on or from another, under way
    runs: std.atomic.Value(bool) = .init(false), // has its program started?
    prefers: []const u8 = "", // the address of the one that is to lead (with mutex)
    next_lead: []const u8 = "", // which copy is to lead instead of this one
    owes: bool = false, // is the journal to get lines of the log yet, as it starts?
    refresh_at: i64 = 0, // when it may get the journal's files again (the program's thread's)
    guest: std.atomic.Value(bool) = .init(false), // has it no copy (yet)?
    seeds: []const []const u8 = &.{}, // whom a guest asks
    agreed_was: [IN_STEP]u64 = @splat(std.math.maxInt(u64)), // what was agreed in the watch's last rounds, the oldest at agreed_at (its thread's)
    agreed_at: usize = 0,
    told_ready: [2]u64 = .{ 0, 0 }, // the term in which it said that its program is there, and how many plans there had been (its thread's)
    told: std.atomic.Value(bool) = .init(false), // that it may have been removed?
    gone: std.atomic.Value(bool) = .init(false), // is it none of the servers any more?
    mutex: std.Io.Mutex = .init,
    led: []const u8 = "", // ... who leads, as it was told
    watched: bool = false, // does its thread run?
    epoch: std.atomic.Value(u32) = .init(0), // the last division that this copy's program had

    /// Is what runs what the copies agreed on, not the program given? But for one alone.
    pub fn follows(k: *Cluster, journal: []const u8) bool {
        var arena: std.heap.ArenaAllocator = .init(gpa);
        defer arena.deinit();
        const a = arena.allocator();
        const y = k.copies orelse return true;
        const x = y.servers(a) catch return true;
        return (!k.isAlone(x.plan) or k.owes) and files.exists(with(a, journal, ".releases/current") catch return true);
    }

    // (a plan from before this server joined names only others)
    fn isAlone(k: *const Cluster, plan: copies.Plan) bool {
        return plan.servers.len == 1 and eql(u8, plan.servers[0], k.name);
    }

    fn failed(k: *Cluster, comptime f: []const u8, args: anytype) error{ Failed, OutOfMemory } {
        k.why = try std.fmt.allocPrint(k.a, f, args);
        return error.Failed;
    }

    /// Before the journal is opened, whose lock this server has: this copy has a log then,
    /// and the journal is as that says. error.Failed: why, which stays the caller's.
    pub fn enter(a: Allocator, o: Options, program: []const u8, journal: []const u8, root: []const u8, work: *Work, why: *[]const u8) !*Cluster {
        const k = try gpa.create(Cluster);
        k.* = .{ .a = a, .o = o, .file = undefined, .key = undefined, .name = "", .address = "", .journal = journal, .dir = try with(a, journal, ".copies"), .root = root, .work = work };
        k.begin(program) catch |e| {
            why.* = if (e == error.Failed) k.why else return e;
            return e;
        };
        return k;
    }

    fn begin(k: *Cluster, program: []const u8) !void {
        const a = k.a;
        k.file = try .read(a, try fileOf(a, k.o, program), &k.why);
        var seeds = k.file.join;
        if (k.o.join.len > 0) {
            seeds = addresses(a, k.o.join) catch return k.failed("--join: want HOST:PORT,...", .{});
            if (k.file.join.len == 0) k.file.join = seeds;
        }
        if (seeds.len == 0) return k.failed("{s} doesn't say where the servers are: join = HOST:PORT", .{k.file.path});
        k.address = if (k.o.address.len > 0) k.o.address else ownOf(seeds) orelse
            return k.failed("none of {s} is this machine's: say where the other servers reach this one, with --address=HOST:PORT", .{try std.mem.join(a, ", ", seeds)});
        if (k.o.group > 0) copies.own_group = k.o.group;
        try k.listen();
        try makeDir(a, k.dir);
        try install(a, k);
        const path = try with(a, k.dir, "/log");
        const id = try with(a, k.dir, "/id");
        var log = Log.open(path) catch |e| return k.failed("{s}: {s}", .{ path, if (e == error.InvalidLog) "it isn't a log of the copies" else files.why(e) });
        if (log == null) {
            files.remove(try with(a, k.dir, "/" ++ ADOPTED));
            files.remove(try with(a, k.dir, "/release"));
            files.remove(try with(a, k.dir, "/kept"));
            // (without a log it is another copy than before: it may have voted)
            var b: [4]u8 = undefined;
            files.io.random(&b);
            k.name = try std.fmt.allocPrint(a, "{s}#{x}", .{ k.address, &b });
            try writeSynced(a, id, k.name);
            if (k.o.group == 0) if (files.read(a, try with(a, k.dir, "/others"))) |text| {
                // (it was removed from them)
                if (addresses(a, text)) |all| {
                    if (all.len > 0) seeds = all;
                } else |_| {}
            } else |_| {};
            const mine = for (seeds) |x| {
                if (eql(u8, x, k.address)) break true;
            } else false;
            if (k.file.key) |key| k.key = key;
            if (k.o.group > 0) {
                if (k.file.key == null) return k.failed("{s} has no secret", .{k.file.path});
                if (k.o.founds) try k.first(path) else if (k.o.half > 0) try k.joinHalf(seeds) else try k.join(seeds);
            } else if (k.file.key == null) {
                if (!mine) return k.failed("{s} has no secret: copy the file from a server that is there", .{k.file.path});
                try k.file.found(a);
                k.key = k.file.key.?;
                try k.first(path);
            } else if (mine and seeds.len == 1) {
                // (it may have lost its files, and the others go on)
                if (k.waitFor(ALONE)) |x| try k.join(&.{x}) else try k.first(path);
            } else {
                k.key = k.file.key.?;
                try k.join(seeds);
            }
            log = Log.open(path) catch null;
        } else {
            k.key = k.file.key orelse return k.failed("{s} was one of several copies, of servers that this one doesn't know. Copy {s} from one of them. Or, to begin with this one: stop them all, take the one whose journal is the longest, and remove its {s}", .{ k.journal, FILE, k.dir });
            k.name = std.mem.trim(u8, try files.read(a, id), " \n");
            // (is it one that only follows the group that it is to have half of?)
            const half = try with(a, k.dir, HALF);
            const of_ = std.fmt.parseInt(u16, std.mem.trim(u8, files.read(a, half) catch "", " \n"), 10) catch 0;
            const shadows_ = of_ > 0 and !(try std.json.parseFromSliceLeaky(copies.Plan, a, log.?.base.members, .{})).copies.map.contains(k.name);
            k.o.half = if (shadows_) of_ else 0;
            if (shadows_) copies.own_group = of_ else files.remove(half);
            if (!eql(u8, addressOf(k.name), k.address))
                return k.failed("this server was at {s}, and is now at {s}: start it with --address={s}, or, to have it join as a new one, --remove={s} and remove {s}", .{ addressOf(k.name), k.address, addressOf(k.name), addressOf(k.name), k.dir });
        }
        k.secret = try with(a, k.dir, "/secret");
        try writeSynced(a, k.secret, try std.fmt.allocPrint(a, "{x}\n", .{&k.key}));
        if (k.isGuest()) return;
        try k.goOn(log orelse return k.failed("{s} isn't there", .{path}));
    }

    // The log is there, and the journal: works out where that is in it, and takes part.
    fn goOn(k: *Cluster, given_: *Log) !void {
        const a = k.a;
        var cut = false;
        const log = try k.mendLog(given_);
        const kept = files.read(a, try with(a, k.dir, "/kept")) catch "";
        if (std.fmt.parseInt(u64, kept, 10) catch null) |at| {
            const to = @max(at, log.base.at);
            if (files.stat(k.journal)) |st| if (st.size > to) try files.cut(k.journal, to);
        }
        const n = fit(gpa, log, k.journal, &cut) catch |e| return if (e == error.Shorter) k.failed("{s} holds less than the copies' log says: is it another journal? (Remove it and {s}, and this copy gets the others')", .{ k.journal, k.dir }) else e;
        if (cut) say("copies: {s} ended with what was never agreed on, or not all of it was on disk: it gets those lines from the copies' log", .{k.journal});
        // (where that ends now, also if it is another's journal: cut to where the former one ended, it would lack lines)
        if (kept.len > 0) try k.isKept(if (files.stat(k.journal)) |st| st.size else 0);
        k.given.store(n, .release);
        k.owes = for (log.entries.items[@intCast(n - log.base.n)..]) |e| {
            if (e.kind == .line or e.kind == .adopt) break true;
        } else false;
        k.copies = try Copies.start(k.name, k.key, k.o.timeout, log, n, k.root, &k.tells);
        if (k.watched) return;
        k.watched = true;
        (try std.Thread.spawn(.{ .stack_size = 1 << 20 }, watch, .{k})).detach();
    }

    // The first of all: its journal is what the others get.
    fn first(k: *Cluster, path: []const u8) !void {
        const a = k.a;
        const text = files.read(a, k.journal) catch |e| if (e == error.FileNotFound) "" else return e;
        const at = if (std.mem.lastIndexOfScalar(u8, text, '\n')) |i| i + 1 else 0;
        const log = try Log.create(path, .{ .at = at, .members = try k.planOf(&.{k.name}) });
        log.close();
        if (!k.o.every and k.o.group == 0) say("servers: one of them takes all events, and another takes its place if it fails", .{});
    }

    // The plan that copies with these names begin with. (Two can't tell which of them failed: servers.ray.)
    fn planOf(k: *Cluster, names: []const []const u8) ![]const u8 {
        var x = copies.Plan{
            .servers = names,
            .backups = if (k.o.every or k.o.group > 0) EVERY else k.o.backups orelse 2,
            .replace_after = k.o.replace_after orelse REPLACE_AFTER,
            .balance = (k.o.balance orelse 1) > 0,
            .full = if (k.o.every) "*" else if (names.len > 1) addressOf(names[1]) else "",
            .copies = .{},
        };
        for (names, 0..) |n, i| try x.copies.map.put(k.a, n, if (i == 0 or names.len > 2) .votes else .step);
        return std.fmt.allocPrint(k.a, "{f}", .{std.json.fmt(x, .{ .emit_strings_as_arrays = false })});
    }

    // Has the others take this one in, and gets their journal.
    fn join(k: *Cluster, seeds: []const []const u8) !void {
        const a = k.a;
        var others: std.ArrayList([]const u8) = .empty;
        for (seeds) |x| if (!eql(u8, x, k.address)) try others.append(a, x);
        var told = false;
        var fits = k.o.group > 0;
        while (true) {
            var other_secret = false;
            const x = try askLeader(&k.pool, a, others.items, k.key, if (fits) .{ .op = .join, .name = k.name } else .{ .op = .about }, 5_000, &other_secret) orelse {
                if (other_secret) return k.failed("{s} has another secret than the servers", .{k.file.path});
                if (!told) say("servers: waiting for one that leads, at {s}", .{try std.mem.join(a, ", ", others.items)});
                told = true;
                continue;
            };
            if ((x.split.len > 0) != k.o.every and k.o.group == 0) return k.failed("the events of the servers at {s} are {s}in groups: --independent-by and the like {s}", .{ try std.mem.join(a, ", ", others.items), if (x.split.len > 0) "" else "not ", if (x.split.len > 0) "are to be given, or left to them with an empty journal" else "aren't for them" });
            if (!fits) {
                if (k.o.fits) |y| if (try y.ask(y, a, &x)) |why| return k.failed("{s}", .{why});
                fits = true;
                continue;
            }
            if (x.plan.copies.map.contains(k.name)) {
                try k.putAside();
                fetch(a, k, x.leader, null) catch |e| {
                    say("servers: the journal didn't come from {s}: {s}", .{ x.leader, files.why(e) });
                    pause(500);
                    continue;
                };
                return;
            }
            // (one in front of groups has a copy always, and so has a group's process: what it had before may still be counted)
            if (!k.o.every and k.o.group == 0 and isIn(x.plan.servers, k.address) and x.plan.copies.map.count() >= @min(x.plan.servers.len, x.plan.backups + 1)) {
                k.seeds = others.items;
                k.guest.store(true, .release);
                return;
            }
            pause(200);
        }
    }

    // This one is to be a copy of one half of a group that is being divided: until then it only follows that group. If that
    // was divided meanwhile, it joins its own group's others.
    fn joinHalf(k: *Cluster, seeds: []const []const u8) !void {
        const a = k.a;
        const own = k.name;
        copies.own_group = k.o.half;
        k.name = try std.fmt.allocPrint(a, "{s}+{d}", .{ own, k.o.group });
        try writeSynced(a, try with(a, k.dir, "/id"), k.name);
        try writeSynced(a, try with(a, k.dir, HALF), try std.fmt.allocPrint(a, "{d}", .{k.o.half}));
        while (true) : (pause(100)) {
            var other_secret = false;
            const x = try askLeader(&k.pool, a, seeds, k.key, .{ .op = .shadow, .name = k.name, .n = k.o.group }, 5_000, &other_secret) orelse {
                if (other_secret) return k.failed("{s} has another secret than the servers", .{k.file.path});
                continue;
            };
            if (x.why.len == 0 and !isAmong(x.plan.shadows, k.name)) continue;
            if (x.why.len == 0) {
                try k.putAside();
                if (fetch(a, k, x.leader, null)) |_| return else |e| if (e != error.Divided) {
                    say("servers: the journal didn't come from {s}: {s}", .{ x.leader, files.why(e) });
                    pause(400);
                    continue;
                }
            }
            break;
        }
        copies.own_group = k.o.group;
        k.o.half = 0;
        k.name = own;
        try writeSynced(a, try with(a, k.dir, "/id"), k.name);
        files.remove(try with(a, k.dir, HALF));
        try k.join(seeds);
    }

    /// Does this copy only follow the group that its own is to have half of?
    pub fn shadows(k: *const Cluster) bool {
        return k.o.half > 0;
    }

    /// By the program's thread: that group's copies agreed on entry n, which divides it, and the journal has it as this half's, on disk, as the last of
    /// its at bytes. From here on this one is a copy of its own group, as all that followed so are.
    pub fn divided(k: *Cluster, n: u64, at: u64) !void {
        const a = k.a;
        const was = k.copies.?;
        const known = try was.entry(a, n);
        const names = (try std.json.parseFromSliceLeaky(copies.Plan, a, known.plan, .{})).shadows;
        if (!isAmong(names, k.name)) return k.failed("{s} isn't one that has half of group {d}", .{ k.name, k.o.half });
        was.stop();
        const log = try Log.create(try with(a, k.dir, "/log"), .{ .n = n, .term = known.term, .at = at, .members = try k.planOf(names) });
        try log.sync();
        log.close();
        was.log.close();
        files.remove(try with(a, k.dir, HALF));
        copies.own_group = k.o.group;
        k.o.half = 0;
        try k.goOn((try Log.open(try with(a, k.dir, "/log"))) orelse return error.FileNotFound);
    }

    // The events that this server had by itself are kept beside those of the others.
    fn putAside(k: *Cluster) !void {
        if (try aside(k.a, k.journal)) |left| say("servers: what this server had is in {s} now", .{left});
    }

    // ---- the network

    fn listen(k: *Cluster) !void {
        if (k.o.peers.len > 0) {
            const server = try web.Server.listen(k.a, try with(k.a, "unix:", k.o.peers), undefined, &k.why);
            k.fd = server.fd;
            const t = try std.Thread.spawn(.{ .stack_size = 1 << 20 }, accept, .{k});
            return t.detach();
        }
        const colon = std.mem.lastIndexOfScalar(u8, k.address, ':').?;
        const host = k.address[0..colon];
        const local = eql(u8, host, "localhost") or starts(u8, host, "127.") or eql(u8, host, "[::1]");
        const server = web.Server.listen(k.a, if (local) k.address else k.address[colon..], undefined, &k.why) catch |e| return e;
        k.fd = server.fd;
        const t = try std.Thread.spawn(.{ .stack_size = 1 << 20 }, accept, .{k});
        t.detach();
    }

    fn accept(k: *Cluster) void {
        while (true) {
            const fd = c.accept(k.fd, null, null);
            if (fd < 0) {
                if (c.errno(fd) != .INTR and c.errno(fd) != .CONNABORTED) pause(20);
                continue;
            }
            _ = c.fcntl(fd, c.F.SETFD, @as(c_int, c.FD_CLOEXEC));
            if (k.o.peers.len > 0) {
                const given = handed(fd);
                _ = c.close(fd);
                if (given) |x| k.arrived(x);
                continue;
            }
            const on: c_int = 1;
            _ = c.setsockopt(fd, c.IPPROTO.TCP, c.TCP.NODELAY, &on, @sizeOf(c_int));
            (std.Thread.spawn(.{ .stack_size = 1 << 20 }, sorts, .{ k, fd }) catch {
                _ = c.close(fd);
                continue;
            }).detach();
        }
    }

    // Which group is it for?
    fn sorts(k: *Cluster, fd: c.fd_t) void {
        copies.within(fd, 10);
        var to: [2]u8 = undefined;
        if (c.recv(fd, &to, 2, c.MSG.WAITALL) != 2) {
            _ = c.close(fd);
            return;
        }
        const group = std.mem.readInt(u16, &to, .big);
        if (group == 0) return k.arrived(fd);
        if (k.work.group) |f| f(k.work, group, fd);
        _ = c.close(fd);
    }

    fn arrived(k: *Cluster, fd: c.fd_t) void {
        if (k.copies) |x| return x.accepted(fd);
        // (it only joins yet, or has no copy)
        const does: *const fn (*Cluster, c.fd_t) void = if (k.isGuest()) visited else if (k.listens.load(.acquire)) heard else {
            _ = c.close(fd);
            return;
        };
        (std.Thread.spawn(.{ .stack_size = 1 << 20 }, run_, .{ does, k, fd }) catch {
            _ = c.close(fd);
            return;
        }).detach();
    }

    fn run_(does: *const fn (*Cluster, c.fd_t) void, k: *Cluster, fd: c.fd_t) void {
        does(k, fd);
    }

    // Another server that knows the secret and says something to this one, within that many ms.
    fn waitFor(k: *Cluster, ms: i64) ?[]const u8 {
        const until = clock() + ms;
        k.listens.store(true, .release);
        while (clock() < until) : (pause(20)) if (k.speaks.load(.acquire)) return k.from;
        k.listens.store(false, .release);
        return if (k.speaks.load(.acquire)) k.from else null;
    }

    fn heard(k: *Cluster, fd: c.fd_t) void {
        defer _ = c.close(fd);
        const l = gpa.create(Link) catch return;
        defer gpa.destroy(l);
        @import("copies.zig").within(fd, 1);
        const from = @import("copies.zig").speaker(gpa, l, fd, k.key) catch return orelse return;
        if (eql(u8, addressOf(from), k.address)) return;
        k.from = addressOf(from);
        k.listens.store(false, .release);
        k.speaks.store(true, .release);
    }

    // Somebody asks a guest who leads.
    fn visited(k: *Cluster, fd: c.fd_t) void {
        defer _ = c.close(fd);
        const l = gpa.create(Link) catch return;
        defer gpa.destroy(l);
        copies.within(fd, 10);
        l.init(fd, k.key, false) catch return;
        var what: [1]u8 = undefined;
        l.readExactly(&what) catch return;
        if (what[0] == @backingInt(copies.For.ask)) other(&k.tells, .ask, l);
    }

    fn of(t: *Copies.Tells) *Cluster {
        return @fieldParentPtr("tells", t);
    }

    fn changed(t: *Copies.Tells) void {
        const k = of(t);
        if (k.leads.load(.acquire) and k.copies != null) if (k.copies.?.role != .leader) k.leads.store(false, .release);
        k.work.changed(k.work);
    }

    fn behind(t: *Copies.Tells, who: []const u8, unlike: bool) void {
        const k = of(t);
        if (k.lacks.load(.acquire)) return;
        k.from = gpa.dupe(u8, addressOf(who)) catch return;
        k.unlike = unlike;
        k.lacks.store(true, .release);
        k.work.changed(k.work);
    }

    fn dies(t: *Copies.Tells, why: []const u8) void {
        const k = of(t);
        k.work.dies(k.work, why);
    }

    // Another server's connection: several requests, one after another.
    fn other(t: *Copies.Tells, what: copies.For, l: *Link) void {
        const k = of(t);
        copies.within(l.fd, 120);
        var arena: std.heap.ArenaAllocator = .init(gpa);
        defer arena.deinit();
        while (true) {
            _ = arena.reset(.{ .retain_with_limit = 1 << 20 });
            const a = arena.allocator();
            (switch (what) {
                .ask => k.answers(a, l),
                .page => k.pageFor(a, l),
                .grpc => {
                    if (k.passer) |p| p.serve(l);
                    return;
                },
                .front => {
                    if (k.passer) |p| p.front(l) else if (k.work.calls) |f| f(k.work, l);
                    return;
                },
                .files => {
                    k.sendFiles(a, l) catch {};
                    return;
                },
                .stage => {
                    k.stage(a, l) catch {};
                    return;
                },
                .back => {
                    k.back(a, l) catch {};
                    return;
                },
                else => return,
            }) catch return;
        }
    }

    fn answers(k: *Cluster, a: Allocator, l: *Link) !void {
        const q = try std.json.parseFromSliceLeaky(Question, a, try get(l, a), .{ .ignore_unknown_fields = true });
        try put(l, a, &.{try std.fmt.allocPrint(a, "{f}", .{std.json.fmt(try k.about(a, q), .{})})});
    }

    fn notes(k: *Cluster, a: Allocator, q: Question) ![]const u8 {
        return if (q.op == .load) if (k.work.noted) |f| f(k.work, a) else "[]" else "";
    }

    fn about(k: *Cluster, a: Allocator, q: Question) !About {
        if (k.isGuest()) {
            const p = k.leader();
            return .{ .leader = p, .text = try k.notes(a, q), .room = if (k.room) |r| r.said() else null };
        }
        const x = k.copies.?;
        const now = x.now();
        var out = About{ .leader = addressOf(now.leader), .leads = now.role == .leader, .takes = k.takes(), .last = .{ now.last_term, now.last }, .given = if (k.runs.load(.acquire)) k.given.load(.acquire) else null, .keeps = x.keeps.load(.acquire) and !k.runs.load(.acquire) };
        if (q.op == .read) {
            out.read = if (k.takes()) x.read() else null;
            return out;
        }
        if (k.work.asked) |f| if (try f(k.work, a, q, &out)) return out;
        out.epoch = k.epoch.load(.acquire);
        if (q.op == .about and q.text.len > 0) if (k.work.splits) |f| f(k.work, q.text);
        if (q.op == .shadow and q.n <= out.epoch) {
            out.why = DIVIDED;
            return out;
        }
        if (q.op == .divides or q.op == .divide) {
            const got = if (k.work.divides) |f| try f(k.work, a, q.text, q.op == .divide) else Halves{ .why = "it is no group" };
            out.leads = out.leads and !got.elsewhere;
            out.text = got.text;
            out.why = got.why;
            return out;
        }
        if (q.op == .load) {
            out.text = try k.notes(a, q);
            out.room = if (k.room) |r| r.said() else null;
            return out;
        }
        if (q.op == .gone) {
            k.told.store(true, .release);
            return out;
        }
        if (q.op == .force) {
            say("copies: {s} is to lead from now on, as --failover said", .{k.address});
            try x.force();
        }
        if (out.leads) switch (q.op) {
            .hand_over => k.work.hands(k.work),
            .lead => if (k.hasAll(a, q.name)) {
                k.setPrefers(q.name);
                k.work.hands(k.work);
                k.setPrefers("");
            },
            .move => out.why = try k.moves(a, q.text),
            .shadow => {
                try x.ask(.shadow, q.name, 0);
                for (0..100) |_| {
                    if (isAmong((try x.servers(a)).plan.shadows, q.name)) break;
                    pause(5);
                }
            },
            .shadows => {
                const was = (try x.servers(a)).plan.shadows;
                try x.ask(.shadows, q.text, 0);
                pause(50);
                const now_ = (try x.servers(a)).plan.shadows;
                // (they hear nothing more, so they are told)
                for (was) |s| if (!isAmong(now_, s)) {
                    _ = questionTo(&k.pool, a, addressOf(s), copies.groupOf(s) orelse continue, k.key, .{ .op = .gone }) catch {};
                };
            },
            .join, .remove, .backups, .replace_after, .leaves, .full, .ready, .balance => {
                try x.ask(switch (q.op) {
                    .join => .join,
                    .remove => .remove,
                    .leaves => .leaves,
                    .replace_after => .replace_after,
                    .full => .full,
                    .balance => .balance,
                    .ready => .ready,
                    else => .backups,
                }, q.name, q.n);
                // (soon, if nothing is in the way)
                for (0..if (q.op == .full or q.op == .ready or q.op == .balance) 0 else 20) |_| {
                    const plan = (try x.servers(a)).plan;
                    if (q.op == .join and isIn(plan.copies.map.keys(), addressOf(q.name)) or q.op == .remove and !isIn(plan.servers, q.name) or q.op == .backups and plan.backups == q.n or q.op == .replace_after and plan.replace_after == q.n or q.op == .leaves and plan.copies.map.get(q.name) orelse .hears == .hears) break;
                    pause(5);
                }
                // (it hears nothing more of what is agreed on, so it is told)
                if (q.op == .remove) for (0..400) |_| {
                    const plan = (try x.servers(a)).plan;
                    if (isIn(plan.servers, q.name)) break;
                    if (!isIn(plan.copies.map.keys(), q.name)) {
                        _ = question(&k.pool, a, q.name, k.key, .{ .op = .gone }) catch {};
                        break;
                    }
                    pause(5);
                };
            },
            else => {},
        };
        const s = try x.servers(a);
        out.plan = s.plan;
        out.away = s.away;
        const all = try a.alloc(Shadow, s.plan.shadows.len);
        for (all, s.plan.shadows) |*to, name| to.* = .{ .address = addressOf(name), .ready = isAmong(s.ready, name) and !isAmong(s.away, name) };
        out.shadows = all;
        return out;
    }

    // Makes a change that balancing chose. Why not, or "".
    fn moves(k: *Cluster, a: Allocator, text: []const u8) ![]const u8 {
        const x = k.copies.?;
        const m = (try std.json.parseFromSliceLeaky(struct { change: ?copies.Moved = null }, a, text, .{ .ignore_unknown_fields = true })).change;
        if (!(try x.servers(a)).plan.balance) return if (m == null) "" else "the servers have --balance=off";
        try x.ask(.move, text, 0);
        const y = m orelse return "";
        for (0..200) |_| {
            pause(10);
            const all = (try x.servers(a)).plan.moves;
            if (all.len == 0 or all[all.len - 1].at != y.at) continue;
            say("servers: {s}", .{y.what});
            return "";
        }
        return "nothing can be moved now: the copies have moved meanwhile, or are on the way";
    }

    // Balancing said that another copy is to lead: once that could at once.
    fn goesAsWanted(k: *Cluster) void {
        if (k.o.every or k.o.group > 0 or !k.leads.load(.acquire)) return;
        var arena: std.heap.ArenaAllocator = .init(gpa);
        defer arena.deinit();
        const plan = (k.copies.?.servers(arena.allocator()) catch return).plan;
        if (plan.wants.len == 0 or eql(u8, plan.wants[0], k.address)) return;
        for (plan.copies.map.keys(), plan.copies.map.values()) |name, is| {
            if (is == .hears or !eql(u8, addressOf(name), plan.wants[0]) or isAmong(plan.keeps, name)) continue;
            if (!k.hasAll(arena.allocator(), plan.wants[0])) return;
            k.setPrefers(plan.wants[0]);
            k.work.hands(k.work);
            k.setPrefers("");
        }
    }

    fn sendFiles(k: *Cluster, a: Allocator, l: *Link) !void {
        const had = try std.json.parseFromSliceLeaky([]const Had, a, try get(l, a), .{});
        const p = try gpa.create(Packing); // (the program's thread may come to it late)
        p.* = .{ .a = a };
        k.work.pack(k.work, p);
        p.done.waitUncancelable(files.io);
        defer gpa.destroy(p);
        if (p.pack == null) return error.Closed;
        try p.pack.?.send(a, l, had);
    }

    /// By the program's thread, with all that it was given in the journal, which has at bytes.
    pub fn packs(k: *Cluster, p: *Packing, at: u64) void {
        defer p.done.set(files.io);
        const n = k.given.load(.acquire);
        const known = k.copies.?.entry(p.a, n) catch return;
        p.pack = Pack.make(p.a, k.journal, .{ .epoch = k.epoch.load(.acquire), .n = n, .term = known.term, .at = at, .plan = known.plan, .files = &.{} }) catch null;
    }

    // What this server was started with that holds for all.
    fn tellsOptions(k: *Cluster, to: []const u8) void {
        inline for (.{ "backups", "replace_after", "balance" }) |name| if (@field(k.o, name)) |n| {
            var arena: std.heap.ArenaAllocator = .init(gpa);
            defer arena.deinit();
            if (question(&k.pool, arena.allocator(), to, k.key, .{ .op = @field(@TypeOf(@as(Question, undefined).op), name), .n = n })) |x| {
                if (x.leads and x.why.len == 0) @field(k.o, name) = null;
            } else |_| {}
        };
    }

    // ... that its program is there, and has nearly all: each one that leads anew, and again if it was started again,
    // and after another plan: who leads forgets it of a copy that is only to keep the journal, which may be taken back before that one did.
    fn tellsReady(k: *Cluster, now: Copies.Now) void {
        if (k.o.every) return;
        if (!k.runs.load(.acquire)) k.told_ready = .{ 0, 0 };
        const was = k.agreed_was[k.agreed_at];
        k.agreed_was[k.agreed_at] = now.agreed;
        k.agreed_at = (k.agreed_at + 1) % IN_STEP;
        const given = k.given.load(.acquire);
        if (!k.runs.load(.acquire) or now.leader.len == 0 or std.meta.eql(k.told_ready, .{ now.term, now.plans }) or given + NEXT < now.agreed and given < was) return;
        var arena: std.heap.ArenaAllocator = .init(gpa);
        defer arena.deinit();
        const x = question(&k.pool, arena.allocator(), addressOf(now.leader), k.key, .{ .op = .ready, .name = k.name }) catch return;
        if (x.leads) k.told_ready = .{ now.term, now.plans };
    }

    // Sees whether any copy leads, and, while none does as far as this one knows, whether it was removed.
    fn watch(k: *Cluster) void {
        var last = clock();
        var asked = last;
        while (true) {
            pause(100);
            if (k.isGuest()) continue;
            const now = k.copies.?.now();
            if (now.leader.len > 0) last = clock();
            if (now.leader.len > 0) k.tellsOptions(addressOf(now.leader));
            k.tellsReady(now);
            k.goesAsWanted();
            if (k.passer) |p| p.g.health.tells(k.leads.load(.acquire), clock() - last < HOLDING);
            if (!k.told.swap(false, .acq_rel) and (now.leader.len > 0 or clock() - last < 1000 or clock() - asked < 1000)) continue;
            asked = clock();
            var arena: std.heap.ArenaAllocator = .init(gpa);
            defer arena.deinit();
            const a = arena.allocator();
            // (those that it knows of may all have been replaced meanwhile)
            var all: std.ArrayList([]const u8) = .empty;
            all.appendSlice(a, k.allOthers(a, k.copies.?) catch continue) catch continue;
            for (if (k.o.join.len > 0) addresses(a, k.o.join) catch k.file.join else k.file.join) |to| if (!isIn(all.items, to) and (k.shadows() or !eql(u8, to, k.address))) all.append(a, to) catch continue;
            var at: usize = 0;
            while (at < all.items.len) : (at += 1) {
                const to = all.items[at];
                const x = question(&k.pool, a, to, k.key, .{ .op = .about }) catch continue;
                if (!x.leads) {
                    if (x.leader.len > 0 and (k.shadows() or !eql(u8, x.leader, k.address)) and !isIn(all.items, x.leader)) all.append(a, x.leader) catch {};
                    continue;
                }
                if (isAmong(x.plan.shadows, k.name)) break;
                for (x.plan.servers) |s| {
                    if (eql(u8, s, k.name)) break;
                } else {
                    k.passesTo(to);
                    k.remember(x.plan);
                    return k.work.removed(k.work);
                }
                if (!x.plan.copies.map.contains(k.name)) {
                    // (without a log it would begin anew, if it is the only one that its file names)
                    k.passesTo(to);
                    k.remember(x.plan);
                    return k.work.spare(k.work);
                }
            }
        }
    }

    /// Which copy is to lead instead of this one: one whose program has nearly all by now, for clients not to
    /// wait long. (One that was just started may still have to work through what came meanwhile.)
    pub fn successor(k: *Cluster) void {
        k.mutex.lockUncancelable(files.io);
        const prefers = k.prefers;
        k.mutex.unlock(files.io);
        const until = clock() + READY;
        while (true) : (pause(20)) {
            var arena: std.heap.ArenaAllocator = .init(gpa);
            defer arena.deinit();
            const a = arena.allocator();
            var best: ?u64 = null;
            const x = k.copies.?.servers(a) catch return;
            for (x.plan.copies.map.keys(), x.plan.copies.map.values()) |name, is| {
                if (is == .hears or eql(u8, name, k.name) or away(x.away, name) or prefers.len > 0 and !eql(u8, addressOf(name), prefers)) continue;
                const y = question(&k.pool, a, addressOf(name), k.key, .{ .op = .about }) catch continue;
                // (those with a vote needn't get one first)
                const given = y.given orelse 0;
                if (best != null and given <= best.?) continue;
                best = given;
                k.next_lead = gpa.dupe(u8, name) catch return;
            }
            const has = best orelse return;
            if (has > 0 and has + NEXT >= k.copies.?.now().agreed or clock() > until) return;
        }
    }

    // Could the copy at that address lead at once?
    fn hasAll(k: *Cluster, a: Allocator, address: []const u8) bool {
        const y = question(&k.pool, a, address, k.key, .{ .op = .about }) catch return false;
        return (y.given orelse return false) + NEXT >= k.copies.?.now().agreed;
    }

    fn setPrefers(k: *Cluster, address: []const u8) void {
        k.mutex.lockUncancelable(files.io);
        defer k.mutex.unlock(files.io);
        k.prefers = k.a.dupe(u8, address) catch "";
    }

    fn away(all: []const []const u8, name: []const u8) bool {
        for (all) |w| if (eql(u8, w, name)) return true;
        return false;
    }

    /// The program's thread doesn't lead any more: that copy is to. Whether there is one.
    pub fn handOver(k: *Cluster) bool {
        const to = k.next_lead;
        k.next_lead = "";
        if (to.len == 0) return false;
        k.copies.?.ask(.lead, to, 0) catch return false;
        return true;
    }

    /// This server ends, or has no copy any more: what counts needn't wait for it.
    pub fn leaves(k: *Cluster) void {
        const x = k.copies orelse return;
        const until = clock() + 2000;
        while (clock() < until) : (pause(5)) {
            // (the one that this one handed over to may be about to lead, and needs this one for that)
            const to = x.now().leader;
            if (to.len == 0) continue;
            if (eql(u8, to, k.name)) return;
            var arena: std.heap.ArenaAllocator = .init(gpa);
            defer arena.deinit();
            const plan = (x.servers(arena.allocator()) catch return).plan;
            // (if several have a vote, one more or less makes no difference)
            for (plan.copies.map.keys(), plan.copies.map.values()) |name, is| if (is == .votes and !eql(u8, name, to) and !eql(u8, name, k.name)) return;
            const got = question(&k.pool, arena.allocator(), addressOf(to), k.key, .{ .op = .leaves, .name = k.name }) catch return;
            if (got.leads and got.plan.copies.map.get(k.name) orelse .hears == .hears) return;
        }
    }

    pub fn isGuest(k: *Cluster) bool {
        return k.guest.load(.acquire);
    }

    // This server has no copy any more: what it still has to pass on goes there.
    fn passesTo(k: *Cluster, to: []const u8) void {
        k.mutex.lockUncancelable(files.io);
        k.led = gpa.dupe(u8, to) catch "";
        k.mutex.unlock(files.io);
        k.gone.store(true, .release);
    }

    // The address of the one that leads, or "".
    pub fn leader(k: *Cluster) []const u8 {
        if (!k.isGuest() and !k.gone.load(.acquire)) return addressOf(k.copies.?.now().leader);
        k.mutex.lockUncancelable(files.io);
        defer k.mutex.unlock(files.io);
        return k.led;
    }

    /// While this server has no copy: what it passes on, others answer. Returns once it is to have
    /// one, and has the journal for it.
    pub fn waits(k: *Cluster) !void {
        say("servers: enough of them have a copy: this one passes on what it is asked", .{});
        var last = clock();
        while (true) {
            var arena: std.heap.ArenaAllocator = .init(gpa);
            defer arena.deinit();
            const a = arena.allocator();
            const got = try askLeader(&k.pool, a, k.seeds, k.key, .{ .op = .about }, 300, &k.other_secret);
            {
                k.mutex.lockUncancelable(files.io);
                defer k.mutex.unlock(files.io);
                const now = if (got) |x| x.leader else "";
                if (!eql(u8, now, k.led)) k.led = try gpa.dupe(u8, now); // (few)
            }
            if (got != null) last = clock();
            if (k.passer) |p| p.g.health.tells(false, clock() - last < HOLDING);
            const x = got orelse continue;
            if (!isIn(x.plan.servers, k.address)) {
                k.remember(x.plan);
                return k.work.removed(k.work);
            }
            // (any of them may be asked who leads)
            if (x.plan.servers.len != k.seeds.len + 1) {
                var all: std.ArrayList([]const u8) = .empty;
                for (x.plan.servers) |s| if (!eql(u8, s, k.name)) try all.append(gpa, try gpa.dupe(u8, addressOf(s)));
                k.seeds = all.items;
            }
            k.tellsOptions(x.leader);
            if (x.plan.copies.map.contains(k.name)) {
                try k.putAside();
                if (fetch(a, k, x.leader, null)) |_| {
                    const path = try with(a, k.dir, "/log");
                    return k.goOn((try Log.open(path)) orelse return error.FileNotFound);
                } else |e| say("servers: the journal didn't come from {s}: {s}", .{ x.leader, files.why(e) });
            }
            pause(200);
        }
    }

    /// It takes part from now on, and its program runs, or only keeps the journal.
    pub fn takesPart(k: *Cluster, runs: bool) void {
        k.guest.store(false, .release);
        k.runs.store(runs, .release);
    }

    // Where the others are, for one that is removed: raisin-cluster may name only this one.
    fn remember(k: *Cluster, plan: copies.Plan) void {
        var arena: std.heap.ArenaAllocator = .init(gpa);
        defer arena.deinit();
        const a = arena.allocator();
        var out: std.ArrayList(u8) = .empty;
        for (plan.servers) |s| out.print(a, "{s}{s}", .{ if (out.items.len > 0) "," else "", addressOf(s) }) catch return;
        writeSynced(a, with(a, k.dir, "/others") catch return, out.items) catch {};
    }

    /// It isn't one of the servers any more. (If it is started again, it joins as a new one.)
    pub fn forgets(k: *Cluster) void {
        files.remove(with(k.a, k.dir, "/log") catch return);
    }

    /// This server is to have no copy: its files are those of nobody then.
    pub fn giveUp(k: *Cluster) !void {
        k.copies.?.stop();
        files.remove(try with(k.a, k.dir, "/log"));
        try k.putAside();
    }

    // ---- another release for all copies (live.zig), which the one that leads makes in a copy of its journal

    /// That copy.
    pub fn next(k: *Cluster, a: Allocator) ![]const u8 {
        return std.fmt.allocPrint(a, "{s}/next/{s}", .{ k.dir, std.fs.path.basename(k.journal) });
    }

    /// By the program's thread, while the program is paused, with all that it had in the journal. (Links
    /// will do: what makes the switch replaces files, and changes none.)
    pub fn copyNext(k: *Cluster) !void {
        var arena: std.heap.ArenaAllocator = .init(gpa);
        defer arena.deinit();
        const a = arena.allocator();
        const to = try k.next(a);
        try removeAll(a, std.fs.path.dirname(to).?);
        for (try beside(a, k.journal)) |ext| {
            if (stays(ext)) continue;
            const path = try with(a, to, ext);
            try makeDir(a, std.fs.path.dirname(path).?);
            const from = try with(a, k.journal, ext);
            if (c.link(try a.dupeSentinel(u8, from, 0), try a.dupeSentinel(u8, path, 0)) != 0) try writeSynced(a, path, try files.read(a, from));
        }
    }

    pub const Agreed = struct { id: []const u8, n: u64 };

    /// Has the copies agree to go on from what was made of that: which entry says so. error.Failed: they
    /// don't (why).
    pub fn agreeNext(k: *Cluster, a: Allocator) !Agreed {
        var b: [8]u8 = undefined;
        files.io.random(&b);
        const id = try std.fmt.allocPrint(a, "{x}", .{&b});
        const from = try k.next(a);
        const plan = (try k.copies.?.servers(a)).plan;
        const s = try gpa.create(Staging);
        s.* = .{ .k = k, .users = .init(1) };
        defer s.leave();
        const own = s.arena.allocator();
        var to: std.ArrayList(Staging.To) = .empty;
        var voters: usize = 0;
        for (plan.copies.map.keys(), plan.copies.map.values()) |name, is| {
            if (is == .votes) voters += 1;
            if (!eql(u8, name, k.name)) try to.append(own, .{ .s = s, .name = try own.dupe(u8, name), .is = is, .pack = try Pack.make(own, from, .{ .id = try own.dupe(u8, id) }) });
        }
        s.to = to.items;
        // (this one has it by its name there)
        const all = try beside(a, from);
        const dir = try std.fmt.allocPrint(a, "{s}/staged/{s}", .{ k.dir, id });
        try removeAll(a, std.fs.path.dirname(dir).?);
        try makeDir(a, dir);
        const sent = try a.alloc(Sent, all.len);
        for (sent, all, 0..) |*x, ext, i| {
            const path = try std.fmt.allocPrint(a, "{s}/{d}", .{ dir, i });
            try files.rename(try with(a, from, ext), path);
            const fd = c.open(try a.dupeSentinel(u8, path, 0), .{ .CLOEXEC = true }, @as(c.mode_t, 0));
            if (fd < 0) return error.InputOutput;
            defer _ = c.close(fd);
            if (c.fsync(fd) != 0) return error.InputOutput;
            x.* = .{ .ext = ext, .size = (files.stat(path) orelse return error.FileNotFound).size };
        }
        try writeSynced(a, try with(a, dir, "/files"), try std.fmt.allocPrint(a, "{f}", .{std.json.fmt(sent, .{})}));
        try removeAll(a, std.fs.path.dirname(from).?);
        for (s.to) |*t| {
            _ = s.users.fetchAdd(1, .acq_rel);
            (std.Thread.spawn(.{ .stack_size = 1 << 20 }, Staging.send, .{t}) catch {
                _ = s.users.fetchSub(1, .acq_rel);
                t.state.store(.failed, .release);
                continue;
            }).detach();
        }
        // (most of those with a vote, this one among them, and one that is in step: another that leads has it then)
        while (true) : (pause(1)) {
            var need = voters / 2;
            var may = @as(usize, 0);
            var no = false;
            var waits_ = false;
            for (s.to) |*t| switch (t.is) {
                .hears => {},
                .votes => switch (t.state.load(.acquire)) {
                    .has => need -|= 1,
                    .sending => may += 1,
                    .failed => {},
                },
                .step => switch (t.state.load(.acquire)) {
                    .has => {},
                    .sending => waits_ = true,
                    .failed => no = true,
                },
            };
            if (no or need > may) {
                var why: std.ArrayList(u8) = .empty;
                for (s.to) |*t| if (t.state.load(.acquire) == .failed) try why.print(a, "{s}{s}: {s}", .{ if (why.items.len > 0) ", " else "", addressOf(t.name), t.why });
                return k.failed("too few copies have it, so nothing was changed: {s}", .{why.items});
            }
            if (need == 0 and !waits_) break;
        }
        const p = try k.copies.?.propose(.adopt, id, true);
        const n = k.copies.?.agree(p) orelse return k.failed("this copy lost the lead: the next one's page says which version runs", .{});
        return .{ .id = id, .n = n };
    }

    // What another copy sends for that. Its answer is empty, or why not.
    fn stage(k: *Cluster, a: Allocator, l: *Link) !void {
        const h = try std.json.parseFromSliceLeaky(Header, a, try get(l, a), .{});
        for (h.id) |b| if (!std.ascii.isHex(b)) return error.InvalidArgument;
        const all = try with(a, k.dir, "/staged");
        const in = try with(a, k.dir, "/staging");
        const why: []const u8 = if (receive(a, l, h, in)) |_| blk: {
            try removeAll(a, all);
            try makeDir(a, all);
            files.rename(in, try std.fmt.allocPrint(a, "{s}/{s}", .{ all, h.id })) catch |e| break :blk files.why(e);
            syncDir(a, all);
            break :blk "";
        } else |e| files.why(e);
        try put(l, a, &.{why});
    }

    /// By the program's thread, while the program doesn't run: from entry n on the journal is the one that
    /// all copies agreed on. false: this copy hasn't got it.
    pub fn adopt(k: *Cluster, id: []const u8, n: u64) !bool {
        var arena: std.heap.ArenaAllocator = .init(gpa);
        defer arena.deinit();
        const a = arena.allocator();
        const dir = try std.fmt.allocPrint(a, "{s}/staged/{s}", .{ k.dir, id });
        const text = files.read(a, try with(a, dir, "/files")) catch return false;
        const at = for (try std.json.parseFromSliceLeaky([]const Sent, a, text, .{})) |f| {
            if (f.ext.len == 0) break f.size;
        } else 0;
        const known = try k.copies.?.entry(a, n);
        try k.goesOnFrom(a, dir, .{ .n = n, .term = known.term, .at = at, .plan = known.plan });
        return true;
    }

    /// This copy is to get the journal of another that has gone over to the release that it lacks.
    pub fn lacksNext(k: *Cluster, a: Allocator) !void {
        const to = addressOf(k.copies.?.now().leader);
        const others = try k.allOthers(a, k.copies.?);
        k.from = try gpa.dupe(u8, if (to.len > 0 and (k.shadows() or !eql(u8, to, k.address))) to else if (others.len > 0) others[0] else return k.failed("{s} lacks the release that it is to go on from", .{k.journal}));
        k.unlike = false;
        k.lacks.store(true, .release);
    }

    /// The program runs now, from the journal, which has size bytes. A server that is alone may have gone over to
    /// another program as it started: the journal is another then.
    pub fn begun(k: *Cluster, size: u64) !void {
        var arena: std.heap.ArenaAllocator = .init(gpa);
        defer arena.deinit();
        const a = arena.allocator();
        const now = try k.release(a);
        const path = try with(a, k.dir, "/release");
        const was = files.read(a, path) catch "";
        if (eql(u8, now, was)) return;
        if (was.len > 0 and k.isAlone((try k.copies.?.servers(a)).plan)) try k.copies.?.rebase(k.given.load(.acquire), size);
        try writeSynced(a, path, now);
    }

    fn release(k: *Cluster, a: Allocator) ![]const u8 {
        return std.mem.trim(u8, files.read(a, try with(a, k.journal, ".releases/current")) catch "", " \n");
    }

    // The log as it is to be for the journal, which was changed since it was written: all of it, or (after a crash) none.
    fn mendLog(k: *Cluster, log: *Log) !*Log {
        const a = k.a;
        const path = try with(a, k.dir, "/" ++ ADOPTED);
        if (files.read(a, path)) |text| {
            const x = try std.json.parseFromSliceLeaky(Adopted, a, text, .{});
            var out = log;
            if (x.n > log.last()) {
                out = try Log.create(try with(a, k.dir, "/log"), .{ .n = x.n, .term = x.term, .at = x.at, .members = x.plan });
                if (log.term > x.term) try out.votes(log.term, log.vote);
                try out.sync();
                log.close();
            } else if (x.n > log.base.n) try log.drop(x.n, x.at, x.plan);
            files.remove(path);
            return out;
        } else |_| {}
        // (begun)
        const was = files.read(a, try with(a, k.dir, "/release")) catch "";
        if (was.len == 0 or eql(u8, was, try k.release(a))) return log;
        var plan = log.base.members;
        for (log.entries.items) |e| if (e.kind == .members) {
            plan = e.text;
        };
        if (!k.isAlone(try std.json.parseFromSliceLeaky(copies.Plan, a, plan, .{}))) return log;
        var n = log.base.n;
        plan = log.base.members;
        for (log.entries.items, n + 1..) |e, i| if (e.kind == .line) {
            n = i;
        };
        for (log.entries.items[0..@intCast(n - log.base.n)]) |e| if (e.kind == .members) {
            plan = e.text;
        };
        try log.drop(n, if (files.stat(k.journal)) |st| st.size else 0, plan);
        return log;
    }

    // ---- requests for that

    /// Has the one that leads, at `to`, answer such a request (a line), and says so to fd: not all of it, if
    /// this returns false.
    pub fn passBack(k: *Cluster, a: Allocator, to: []const u8, line: []const u8, fd: c.fd_t) !bool {
        _ = k.asked.fetchAdd(1, .acq_rel);
        defer _ = k.asked.fetchSub(1, .acq_rel);
        const l = try a.create(Link);
        try copies.connect(l, to, k.key, .back);
        defer _ = c.close(l.fd);
        copies.within(l.fd, 0);
        try put(l, a, &.{line});
        var w = Gone{ .fd = fd, .to = l.fd };
        const t = try std.Thread.spawn(.{ .stack_size = 1 << 20 }, Gone.work, .{&w});
        defer w.end(t);
        var buf: [4096]u8 = undefined;
        var whole = false;
        while (true) {
            const n = l.read(&buf) catch return whole;
            files.put(fd, buf[0..n]);
            whole = whole or std.mem.indexOfScalar(u8, buf[0..n], 0) != null;
        }
    }

    /// ... of the group, at a server that has a copy of it: all that is said.
    pub fn askBack(k: *Cluster, a: Allocator, to: []const u8, group: u16, line: []const u8) ![]const u8 {
        const l = try a.create(Link);
        try copies.connectTo(l, to, k.key, .back, group);
        defer _ = c.close(l.fd);
        copies.within(l.fd, 0);
        try put(l, a, &.{line});
        var out: std.ArrayList(u8) = .empty;
        var buf: [4096]u8 = undefined;
        while (true) try out.appendSlice(a, buf[0 .. l.read(&buf) catch return out.items]);
    }

    fn back(k: *Cluster, a: Allocator, l: *Link) !void {
        _ = k.asked.fetchAdd(1, .acq_rel);
        defer _ = k.asked.fetchSub(1, .acq_rel);
        const line = try get(l, a);
        const fd = try @import("live.zig").connect(a, k.journal) orelse return error.Closed;
        defer _ = c.close(fd);
        copies.within(l.fd, 0);
        files.put(fd, try with(a, line, "\n"));
        var w = Gone{ .fd = l.fd, .to = fd };
        const t = try std.Thread.spawn(.{ .stack_size = 1 << 20 }, Gone.work, .{&w});
        defer w.end(t);
        var buf: [4096]u8 = undefined;
        while (true) {
            const n = c.read(fd, &buf, buf.len);
            if (n < 0 and c.errno(n) == .INTR) continue;
            if (n <= 0) return;
            try l.write(buf[0..@intCast(n)]);
        }
    }

    // Closes one connection as whoever is at the end of another, who has nothing more to say, gives up.
    const Gone = struct {
        fd: c.fd_t,
        to: c.fd_t,
        over: std.atomic.Value(bool) = .init(false),

        fn work(w: *Gone) void {
            const on: c_int = 1;
            _ = c.setsockopt(w.fd, c.SOL.SOCKET, c.SO.KEEPALIVE, &on, @sizeOf(c_int));
            _ = c.setsockopt(w.to, c.SOL.SOCKET, c.SO.KEEPALIVE, &on, @sizeOf(c_int));
            while (!w.over.load(.acquire)) {
                var p = [_]c.pollfd{.{ .fd = w.fd, .events = c.POLL.IN, .revents = 0 }};
                if (c.poll(&p, 1, 50) <= 0) continue;
                var b: [1]u8 = undefined;
                const n = c.recv(w.fd, &b, 1, c.MSG.DONTWAIT | c.MSG.PEEK);
                if (n > 0) {
                    pause(50);
                } else if (n == 0 or c.errno(n) != .AGAIN and c.errno(n) != .INTR) {
                    _ = c.shutdown(w.to, c.SHUT.RDWR);
                    return;
                }
            }
        }

        fn end(w: *Gone, t: std.Thread) void {
            w.over.store(true, .release);
            t.join();
        }
    };

    // ---- requests

    /// Does this server take requests for its program?
    pub fn takes(k: *Cluster) bool {
        return k.leads.load(.acquire) and !k.handing.load(.acquire);
    }

    /// Can this copy answer what only asks for what there is, though another leads? It waits until its program
    /// has all that counts by now.
    pub fn current(k: *Cluster, a: Allocator) bool {
        if (k.takes()) return k.copies.?.read() != null; // (another may lead by now, that this one doesn't hear)
        if (k.isGuest() or !k.runs.load(.acquire)) return false;
        const to = k.copies.?.now().leader;
        if (to.len == 0) return false;
        const x = question(&k.pool, a, addressOf(to), k.key, .{ .op = .read }) catch return false;
        const n = x.read orelse return false;
        const until = clock() + READING;
        while (k.given.load(.acquire) < n) {
            if (clock() > until) return false;
            pause(1);
        }
        return true;
    }

    /// Has the one that leads answer a request; null: this one does now.
    pub fn pass(k: *Cluster, a: Allocator, r: *const web.Request) !?web.Answer {
        const until = clock() + HOLDING;
        const asks = eql(u8, r.method, "GET") or eql(u8, r.method, "HEAD");
        while (true) {
            if (k.takes()) return null;
            const to = k.leader();
            // (not while this one only follows the group that it is to have half of: see pass.zig's attempt)
            if (to.len > 0 and !eql(u8, to, k.address) and !k.shadows()) {
                var taken = false;
                const text = try std.fmt.allocPrint(a, "{f}", .{std.json.fmt(.{ .method = r.method, .path = r.path, .query = r.query, .headers = r.headers }, .{})});
                if (k.pool.ask(a, to, copies.own_group, k.key, .page, &.{ text, r.body }, 2, &taken)) |got| {
                    const h = try std.json.parseFromSliceLeaky(Head, a, got[0], .{});
                    if (h.status != 0) return .{ .status = h.status, .headers = h.headers, .body = got[1] };
                } else |e| {
                    if (e == error.OutOfMemory) return e;
                    if (taken and !asks) return try unavailable(a, "the copy of the server that led has gone: it may have taken this, or not");
                }
            }
            if (clock() > until) return try unavailable(a, "no copy of the server leads");
            pause(5);
        }
    }

    pub fn unavailable(a: Allocator, words: []const u8) !web.Answer {
        var out = try web.Answer.text(a, 503, words);
        out.headers = &.{ .{ .name = "Content-Type", .value = "text/plain; charset=utf-8" }, .{ .name = "Retry-After", .value = "1" } };
        return out;
    }

    fn pageFor(k: *Cluster, a: Allocator, l: *Link) !void {
        const Asked = struct { method: []const u8, path: []const u8, query: []const u8, headers: []const web.Header };
        const x = try std.json.parseFromSliceLeaky(Asked, a, try get(l, a), .{});
        const r = web.Request{ .method = x.method, .path = x.path, .query = x.query, .headers = x.headers, .body = try get(l, a) };
        const got: web.Answer = (if (k.takes()) k.work.page(k.work, a, &r) catch |e| try web.Answer.text(a, 500, files.why(e)) else null) orelse .{ .status = 0 };
        try put(l, a, &.{ try std.fmt.allocPrint(a, "{f}", .{std.json.fmt(Head{ .status = got.status, .headers = got.headers }, .{})}), got.body });
    }

    // ---- the program's thread

    /// The log needn't have what the journal has on disk, but for what one that is away for a while may lack.
    pub fn mayDrop(k: *Cluster) ?u64 {
        const now = k.copies.?.now();
        const n = k.given.load(.acquire);
        const log: u64 = k.o.log;
        if (n -| now.base < 2 * log) return null;
        // (one that is slow for a moment gets more, but not without end)
        const to = @min(n - log, @max(now.least, n -| 10 * log));
        return if (to -| now.base >= log) to else null; // (the file is written anew)
    }

    /// While the program doesn't run: this copy, which was away for too long, gets the journal of another.
    pub fn refetch(k: *Cluster) !void {
        var arena: std.heap.ArenaAllocator = .init(gpa);
        defer arena.deinit();
        const a = arena.allocator();
        const was = k.copies.?;
        was.stop();
        if (!k.runs.load(.acquire)) try k.unkeep();
        var had = files.read(a, k.journal) catch "";
        // (what counted before it was in the journal)
        const given = k.given.load(.acquire);
        for (was.log.entries.items, was.log.base.n + 1..) |e, n| if (k.unlike and n > given and e.kind == .line) {
            had = try std.mem.concat(a, u8, &.{ had, e.text, "\n" });
        };
        const ran = try k.release(a);
        const last_term = was.now().last_term;
        while (true) {
            fetch(a, k, k.from, was.log) catch |e| {
                if (e == error.Divided) return e; // (it missed that: the others have it, and it joins them, started again)
                say("copies: the journal didn't come from {s}: {s}", .{ k.from, files.why(e) });
                pause(200);
                const x = askLeader(&k.pool, a, (try k.allOthers(a, was)), k.key, .{ .op = .about }, 2000, &k.other_secret) catch null;
                if (x) |y| {
                    k.from = try gpa.dupe(u8, y.leader);
                    continue;
                }
                // (that one is gone, and the others may need this one's vote, which it can't give while it waits)
                if (k.unlike or files.exists(try with(a, k.dir, "/whole"))) continue;
                was.log.close();
                try k.goOn((try Log.open(try with(k.a, k.dir, "/log"))) orelse return error.FileNotFound);
                k.lacks.store(false, .release);
                return;
            };
            break;
        }
        was.log.close();
        const has = files.read(a, k.journal) catch "";
        const log = (try Log.open(try with(k.a, k.dir, "/log"))) orelse return error.FileNotFound;
        // (the events of another release are none of this journal's. Did --failover have one lead without this one meanwhile?)
        if (!eql(u8, ran, try k.release(a)) and !k.unlike and log.base.term < last_term + LEAP) had = "";
        const same = @min(std.mem.findDiff(u8, had, has) orelse had.len, had.len);
        const only = had[if (std.mem.lastIndexOfScalar(u8, had[0..same], '\n')) |i| i + 1 else 0..];
        if (std.mem.count(u8, only, "\n") == 0) {
            say("copies: {s} was away for long: it goes on from another's journal", .{k.address});
        } else {
            const path = try with(a, k.journal, ".unconfirmed");
            const before = files.read(a, path) catch "";
            try writeSynced(a, path, try std.mem.concat(a, u8, &.{ before, only }));
            say("copies: {d} events that only this server had, when --failover had another lead, are now in {s}, and nowhere else: look at them, and enter again what is missing", .{ std.mem.count(u8, only, "\n"), path });
        }
        try k.goOn(log);
        // (only now: what the others said to the copy before doesn't count any more)
        k.lacks.store(false, .release);
    }

    // ---- a copy that only keeps the journal: it adds the lines that come. What is beside the journal (saved states,
    // calls, what was sent) it gets now and then from the one that leads, up to an entry. Where the journal ended then is
    // in FILE.copies/kept: before the program starts, it goes back to there, and is given the rest from the log.

    /// By the program's thread, once the program has ended, with all that it was given in the journal.
    pub fn keepsFrom(k: *Cluster) !void {
        try k.isKept((files.stat(k.journal) orelse return).size);
        k.runs.store(false, .release);
    }

    fn isKept(k: *Cluster, at: u64) !void {
        var arena: std.heap.ArenaAllocator = .init(gpa);
        defer arena.deinit();
        const a = arena.allocator();
        try writeSynced(a, try with(a, k.dir, "/kept"), try std.fmt.allocPrint(a, "{d}", .{at}));
    }

    // Takes back the lines that came since.
    fn unkeep(k: *Cluster) !void {
        var arena: std.heap.ArenaAllocator = .init(gpa);
        defer arena.deinit();
        const a = arena.allocator();
        const text = files.read(a, try with(a, k.dir, "/kept")) catch |e| return if (e == error.FileNotFound) {} else e;
        const at = std.fmt.parseInt(u64, text, 10) catch return;
        if ((files.stat(k.journal) orelse return).size > at) try files.cut(k.journal, at);
    }

    /// The program is to start.
    pub fn runs_(k: *Cluster) !void {
        try k.unkeep();
        files.remove(try with(k.a, k.dir, "/kept"));
    }

    /// Adds lines that count to the journal. (The log has them on disk.)
    pub fn adds(k: *Cluster, a: Allocator, some: []const Entry) !void {
        var out: std.ArrayList(u8) = .empty;
        for (some) |e| if (e.kind == .line) try out.print(a, "{s}\n", .{e.text});
        if (out.items.len == 0) return;
        const fd = c.open(try a.dupeSentinel(u8, k.journal, 0), .{ .ACCMODE = .WRONLY, .CREAT = true, .APPEND = true, .CLOEXEC = true }, @as(c.mode_t, 0o644));
        if (fd < 0) return error.InputOutput;
        defer _ = c.close(fd);
        try writeAll(fd, out.items);
    }

    /// By the program's thread: is it time for that?
    pub fn mayRefresh(k: *Cluster) bool {
        const now = k.copies.?.now();
        return now.agreed -| now.base >= 2 * @as(u64, k.o.log) and clock() >= k.refresh_at;
    }

    /// Takes over the journal's files from the one that leads. The log has what comes after them.
    pub fn refresh(k: *Cluster) !void {
        var arena: std.heap.ArenaAllocator = .init(gpa);
        defer arena.deinit();
        const a = arena.allocator();
        const x = k.copies.?;
        const to = addressOf(x.now().leader);
        k.refresh_at = clock() + 5000; // (if it goes wrong)
        if (to.len == 0 or eql(u8, to, k.address)) return;
        const in = try with(a, k.dir, "/incoming");
        try k.unkeep(); // (this copy may be ahead of that one's journal)
        const h = try sentBy(a, k, to, try hadOf(a, k.journal), in);
        const until = clock() + 5000;
        while (x.now().agreed < h.n) : (pause(5)) if (clock() > until) return;
        if (h.n <= x.now().base or (try x.entry(a, h.n)).term != h.term) return;
        try k.goesOnFrom(a, in, .{ .n = h.n, .term = h.term, .at = h.at, .plan = h.plan });
        k.refresh_at = 0;
    }

    // What is in that directory is the journal's by now, up to that entry.
    fn goesOnFrom(k: *Cluster, a: Allocator, dir: []const u8, x: Adopted) !void {
        try writeSynced(a, try with(a, dir, "/" ++ ADOPTED), try std.fmt.allocPrint(a, "{f}", .{std.json.fmt(x, .{})}));
        try files.rename(dir, try with(a, k.dir, "/whole"));
        syncDir(a, k.dir);
        try install(a, k);
        try k.copies.?.rebase(x.n, x.at);
        k.given.store(x.n, .release);
        if (!k.runs.load(.acquire)) try k.isKept(x.at);
    }

    /// This copy leads, though its program doesn't run: is there another that can? It is to, then.
    pub fn otherLeads(k: *Cluster) !bool {
        var arena: std.heap.ArenaAllocator = .init(gpa);
        defer arena.deinit();
        const a = arena.allocator();
        const x = k.copies.?;
        for ((try x.servers(a)).plan.copies.map.keys(), (try x.servers(a)).plan.copies.map.values()) |name, is| {
            if (is != .votes or eql(u8, name, k.name)) continue;
            const y = question(&k.pool, a, addressOf(name), k.key, .{ .op = .about }) catch continue;
            if (y.given == null) continue;
            try x.ask(.lead, name, 0);
            return true;
        }
        return false;
    }

    fn allOthers(k: *Cluster, a: Allocator, x: *Copies) ![]const []const u8 {
        var out: std.ArrayList([]const u8) = .empty;
        for ((try x.servers(a)).plan.servers) |s| if (!eql(u8, s, k.name)) try out.append(a, addressOf(s));
        return out.items;
    }
};

/// Hands a connection to the process that listens at path.
pub fn hand(path: []const u8, fd: c.fd_t) !void {
    const to = web.reach(path) orelse return error.Closed;
    defer _ = c.close(to);
    var b = [1]u8{0};
    var v = [1]std.posix.iovec_const{.{ .base = &b, .len = 1 }};
    var control: Control = .{ .fd = fd };
    const m = c.msghdr_const{ .name = null, .namelen = 0, .iov = &v, .iovlen = 1, .control = &control, .controllen = @sizeOf(Control), .flags = 0 };
    if (c.sendmsg(to, &m, c.MSG.NOSIGNAL) != 1) return error.Closed;
}

const Control = extern struct { len: usize = 16 + @sizeOf(c.fd_t), level: c_int = c.SOL.SOCKET, type: c_int = 1, fd: c.fd_t, pad: c_int = 0 }; // (SCM_RIGHTS)

fn handed(from: c.fd_t) ?c.fd_t {
    var b: [1]u8 = undefined;
    var v = [1]std.posix.iovec{.{ .base = &b, .len = 1 }};
    var control: Control = .{ .fd = -1 };
    var m = c.msghdr{ .name = null, .namelen = 0, .iov = &v, .iovlen = 1, .control = &control, .controllen = @sizeOf(Control), .flags = 0 };
    if (c.recvmsg(from, &m, c.MSG.CMSG_CLOEXEC) != 1 or m.controllen < 16 + @sizeOf(c.fd_t)) return null;
    return control.fd;
}

// Which of them is this machine's: an address that one can listen at.
pub fn ownOf(all: []const []const u8) ?[]const u8 {
    for (all) |x| {
        const colon = std.mem.lastIndexOfScalar(u8, x, ':') orelse continue;
        var buf: [256]u8 = undefined;
        const host = std.fmt.bufPrintSentinel(&buf, "{s}", .{std.mem.trim(u8, x[0..colon], "[]")}, 0) catch continue;
        var hints = std.mem.zeroes(c.addrinfo);
        hints.socktype = c.SOCK.STREAM;
        var found: ?*c.addrinfo = null;
        if (@backingInt(c.getaddrinfo(host, "0", &hints, &found)) != 0) continue;
        defer c.freeaddrinfo(found.?);
        var it = found;
        while (it) |y| : (it = y.next) {
            const fd = c.socket(@intCast(y.family), c.SOCK.STREAM | c.SOCK.CLOEXEC, 0);
            if (fd < 0) continue;
            defer _ = c.close(fd);
            if (c.bind(fd, y.addr.?, y.addrlen) == 0) return x;
        }
    }
    return null;
}
