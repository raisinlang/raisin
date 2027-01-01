//! The copies of a server, which agree on what happens (design/clusters.md): what
//! cluster/raft.ray decides, in a thread and a V8 of its own, is done here. That
//! thread writes the log (log.zig), and talks to the other copies (link.zig). The
//! thread of the program (serve.zig) proposes lines, and is given those that count.
const std = @import("std");
const files = @import("files.zig");
const engine = @import("engine.zig").own;
const Tools = @import("engine.zig").Tools;
const Raisin = @import("system.zig").Raisin;
const disk = @import("disk.zig");
const links = @import("link.zig");
const logs = @import("log.zig");
const c = std.c;

const Allocator = std.mem.Allocator;
const gpa = std.heap.c_allocator;
const eql = std.mem.eql;
const Link = links.Link;
pub const Log = logs.Log;
pub const Entry = logs.Entry;

/// What a connection is for: its first byte.
pub const For = enum(u8) {
    raft = 'R', // raft.ray's messages
    ask = 'Q', // a question, and its answer (cluster.zig)
    files = 'J', // for a copy that has nothing, or was away for long: the journal
    stage = 'S', // files that all are to go on from soon
    back = 'B', // a request for a rollback, or an upgrade, passed on
    page = 'W', // a request for a page, passed on
    grpc = 'G', // ... for gRPC
    front = 'F', // ... of a client's that a server without a copy has (fronts.zig)
    _,
};

/// Whether each copy has a vote.
pub const Members = std.json.ArrayHashMap(Is);

/// What a copy is (cluster/raft.ray's HEARS, VOTES, STEP).
pub const Is = enum(u8) {
    hears,
    votes,
    step,

    pub fn jsonStringify(x: Is, w: *std.json.Stringify) !void {
        try w.write(@backingInt(x));
    }

    pub fn jsonParse(a: Allocator, source: anytype, o: std.json.ParseOptions) !Is {
        return std.enums.fromInt(Is, try std.json.innerParse(u8, a, source, o)) orelse error.UnexpectedToken;
    }

    pub fn jsonParseFromValue(_: Allocator, v: std.json.Value, _: std.json.ParseOptions) !Is {
        return if (v == .integer) std.enums.fromInt(Is, v.integer) orelse error.UnexpectedToken else error.UnexpectedToken;
    }
};

/// A change that balancing made (load/balance.ray).
pub const Moved = struct { at: i64, group: u32, kind: []const u8, gives: []const u8, gets: []const u8, what: []const u8, reason: []const u8, then: []const u8, back: bool };

/// cluster/servers.ray's: the text of an entry of kind members.
pub const Plan = struct {
    servers: []const []const u8,
    backups: u32,
    replace_after: u32 = 0, // ms (servers.ray)
    copies: Members,
    keeps: []const []const u8 = &.{}, // those that only keep the journal
    shadows: []const []const u8 = &.{}, // those that are to be another group's
    full: []const u8 = "",
    balance: bool = true,
    moves: []const Moved = &.{},
    wants: []const []const u8 = &.{},
};

const Msg = struct {
    kind: []const u8,
    group: u16 = 0,
    from: []const u8,
    term: u64,
    first: u64 = 0,
    last: u64 = 0,
    at: u64 = 0,
    ok: bool = true,
    commit: u64 = 0,
    round: u64 = 0,
    runs: []const [2]u64 = &.{},
    members: []const struct { u64, Members } = &.{},

    fn termOf(m: *const Msg, n: u64) u64 {
        var term: u64 = 0;
        for (m.runs) |x| {
            if (x[0] <= n) term = x[1];
        }
        return term;
    }
};

/// An entry that this copy wants to add, as leader.
pub const Proposal = struct {
    kind: Entry.Kind,
    text: []const u8,
    n: u64 = 0, // its number, once it has one
    state: enum { new, added, lost } = .new,
    kept: bool = true, // does somebody wait for it? (Else it is freed here.)
};

/// Whether this copy leads now, and what counted when that was asked.
pub const Read = struct {
    n: u64 = 0,
    state: enum { asked, yes, no } = .asked,
};

pub const Ask = enum { join, remove, backups, replace_after, lead, leaves, full, ready, balance, move, shadow, shadows };

const Event = union(enum) {
    message: struct { arena: *std.heap.ArenaAllocator, m: Msg, texts: []const Entry },
    propose: *Proposal,
    read: *Read,
    force, // this copy is to lead, whoever has a vote
    drop: struct { n: u64, at: ?u64 },
    ask: struct { what: Ask, name: []const u8, n: u32 },
};

/// How many plans this process has had, of any group.
var plans: std.atomic.Value(u64) = .init(0);
/// The hash of the last: it is worked out again after each drop of the log, and is mostly the same.
var plan_hash: u64 = 0;

const Role = enum { follower, candidate, leader };

pub const Copies = struct {
    name: []const u8, // HOST:PORT, where the others reach it
    key: links.Key,
    group: u16, // of which these are the copies
    silence: u32, // ms
    log: *Log,
    tells: *Tells,

    raisin: *Raisin = undefined, // cluster/main.ray, of the thread
    mutex: std.Io.Mutex = .init,
    more: std.Io.Condition = .init, // something for the thread
    came: std.Io.Condition = .init, // ... for those who wait for what it did
    inbox: std.ArrayList(Event) = .empty,
    reads: std.AutoHashMapUnmanaged(u64, *Read) = .empty,
    read_id: u64 = 0,
    pending: std.ArrayList(*Proposal) = .empty, // that are added and don't count yet
    peers: std.StringHashMapUnmanaged(*Peer) = .empty,
    // (with mutex)
    agreed: u64 = 0, // entries up to there count
    role: Role = .follower,
    leader: []const u8 = "", // who leads, or nobody
    first: u64 = 0, // this leader's first entry
    term: u64 = 0,
    stops: bool = false,
    over: bool = false, // did the thread end?
    seen: i64 = 0, // when somebody led last
    plan: []const u8 = "", // the last one of the log
    keeps: std.atomic.Value(bool) = .init(false), // does it say that this copy only keeps the journal?
    replanned: bool = true, // does raft.ray's thread not know that yet?
    least: u64 = std.math.maxInt(u64), // the leader's: all that it hears from have the entries up to there
    away: []const []const u8 = &.{}, // the leader's: copies that it doesn't hear from
    ready: []const []const u8 = &.{}, // ... that said that their program runs
    away_in: std.heap.ArenaAllocator = .init(gpa),

    /// Who is told of what it does, by its thread.
    pub const Tells = struct {
        /// Something counts now, or the role or the leader has changed.
        changed: *const fn (*Tells) void,
        /// The log doesn't have what this copy lacks: it is to get the journal of who.
        behind: *const fn (*Tells, who: []const u8, unlike: bool) void,
        /// It can't go on.
        dies: *const fn (*Tells, why: []const u8) void,
        /// Another server's connection, which isn't raft.ray's. It is closed after.
        other: *const fn (*Tells, what: For, l: *Link) void,
    };

    /// root: raisin's directory. What it returns stays where it is.
    pub fn start(name: []const u8, key: links.Key, silence: u32, log: *Log, agreed: u64, root: []const u8, tells: *Tells) !*Copies {
        const x = try gpa.create(Copies);
        x.* = .{ .name = name, .key = key, .group = own_group, .silence = silence, .log = log, .tells = tells, .agreed = agreed, .term = log.term };
        x.seen = clock();
        x.planned();
        const t = try std.Thread.spawn(.{ .stack_size = engine.STACK + (2 << 20) }, work, .{ x, root });
        t.detach();
        return x;
    }

    // ---- for the program's thread, and others

    fn give(x: *Copies, e: Event) !void {
        x.mutex.lockUncancelable(files.io);
        defer x.mutex.unlock(files.io);
        if (x.over) return error.Closed;
        try x.inbox.append(gpa, e);
        x.more.signal(files.io);
    }

    /// Adds an entry, if this copy leads. It counts once agree says so.
    pub fn propose(x: *Copies, kind: Entry.Kind, text: []const u8, kept: bool) !*Proposal {
        const p = try gpa.create(Proposal);
        p.* = .{ .kind = kind, .text = try gpa.dupe(u8, text), .kept = kept };
        try x.give(.{ .propose = p });
        return p;
    }

    /// Returns once that proposal counts, with its number; or null: this copy doesn't lead
    /// any more. (What it proposed may count all the same, if the next leader has it.)
    /// p isn't there any more then.
    pub fn agree(x: *Copies, p: *Proposal) ?u64 {
        x.mutex.lockUncancelable(files.io);
        defer x.mutex.unlock(files.io);
        while (p.state == .new or p.state == .added and p.n > x.agreed) x.came.waitUncancelable(files.io, &x.mutex);
        const n: ?u64 = if (p.state == .added) p.n else null;
        gpa.free(p.text);
        gpa.destroy(p);
        return n;
    }

    /// What counted when this was asked, if this copy leads then, or null.
    pub fn read(x: *Copies) ?u64 {
        var r = Read{};
        x.give(.{ .read = &r }) catch return null;
        x.mutex.lockUncancelable(files.io);
        defer x.mutex.unlock(files.io);
        while (r.state == .asked) x.came.waitUncancelable(files.io, &x.mutex);
        return if (r.state == .yes) r.n else null;
    }

    /// Entries after n that count, in memory of a's: at most so many.
    pub fn after(x: *Copies, a: Allocator, n: u64, most: usize) ![]const Entry {
        x.mutex.lockUncancelable(files.io);
        defer x.mutex.unlock(files.io);
        if (x.agreed <= n) return &.{};
        const out = try a.alloc(Entry, @min(x.agreed - n, most));
        for (out, n + 1..) |*to, k| {
            to.* = x.log.get(k);
            to.text = try a.dupe(u8, to.text);
        }
        return out;
    }

    pub const Now = struct { role: Role, leader: []const u8, agreed: u64, first: u64, term: u64, last: u64, last_term: u64, base: u64, least: u64, plans: u64 };

    /// leader: in memory that stays.
    pub fn now(x: *Copies) Now {
        x.mutex.lockUncancelable(files.io);
        defer x.mutex.unlock(files.io);
        return .{ .role = x.role, .leader = x.leader, .agreed = x.agreed, .first = x.first, .term = x.term, .last = x.log.last(), .last_term = if (x.log.entries.getLastOrNull()) |e| e.term else x.log.base.term, .base = x.log.base.n, .least = x.least, .plans = plans.load(.acquire) };
    }

    /// Returns once one of the copies leads, or after ms; whether one does.
    pub fn led(x: *Copies, ms: i64) ?[]const u8 {
        const until = clock() + ms;
        while (true) {
            const n = x.now();
            if (n.leader.len > 0) return n.leader;
            if (clock() >= until) return null;
            pause(5);
        }
    }

    // What the log's last plan is, after a change of the log (with mutex).
    fn planned(x: *Copies) void {
        x.replanned = true;
        var i = x.log.entries.items.len;
        x.plan = while (i > 0) : (i -= 1) {
            if (x.log.entries.items[i - 1].kind == .members) break x.log.entries.items[i - 1].text;
        } else x.log.base.members;
        const h = std.hash.Wyhash.hash(0, x.plan);
        if (@atomicRmw(u64, &plan_hash, .Xchg, h, .acq_rel) != h) _ = plans.fetchAdd(1, .release);
        var arena: std.heap.ArenaAllocator = .init(gpa);
        defer arena.deinit();
        const plan = std.json.parseFromSliceLeaky(Plan, arena.allocator(), x.plan, .{}) catch return;
        x.keeps.store(for (plan.keeps) |n| {
            if (eql(u8, n, x.name)) break true;
        } else false, .release);
    }

    /// The plan by now, in memory of a's, and which copies don't answer the one that leads, if that is this one.
    pub fn servers(x: *Copies, a: Allocator) !struct { plan: Plan, away: []const []const u8, ready: []const []const u8 } {
        x.mutex.lockUncancelable(files.io);
        defer x.mutex.unlock(files.io);
        const plan = try std.json.parseFromSliceLeaky(Plan, a, x.plan, .{ .allocate = .alloc_always });
        const away = try a.alloc([]const u8, x.away.len);
        for (away, x.away) |*to, w| to.* = try a.dupe(u8, w);
        const ready = try a.alloc([]const u8, x.ready.len);
        for (ready, x.ready) |*to, w| to.* = try a.dupe(u8, w);
        return .{ .plan = plan, .away = away, .ready = ready };
    }

    /// Asks for another plan (servers.ray's asked), if this copy leads.
    pub fn ask(x: *Copies, what: Ask, name: []const u8, n: u32) !void {
        try x.give(.{ .ask = .{ .what = what, .name = try gpa.dupe(u8, name), .n = n } });
    }

    /// The term of entry n, and the plan that counted then, in memory of a's.
    pub fn entry(x: *Copies, a: Allocator, n: u64) !struct { term: u64, plan: []const u8 } {
        x.mutex.lockUncancelable(files.io);
        defer x.mutex.unlock(files.io);
        if (n < x.log.base.n or n > x.log.last()) return error.InvalidArgument;
        var plan = x.log.base.members;
        for (x.log.entries.items[0..@intCast(n - x.log.base.n)]) |e| if (e.kind == .members) {
            plan = e.text;
        };
        return .{ .term = if (n == x.log.base.n) x.log.base.term else x.log.get(n).term, .plan = try a.dupe(u8, plan) };
    }

    /// Has this copy lead though the others can't agree to it.
    pub fn force(x: *Copies) !void {
        try x.give(.force);
    }

    /// The journal has all entries up to n, on disk: the log needn't.
    pub fn drop(x: *Copies, n: u64) !void {
        try x.give(.{ .drop = .{ .n = n, .at = null } });
    }

    /// The journal is another now: what came up to entry n is its first at bytes.
    pub fn rebase(x: *Copies, n: u64, at: u64) !void {
        try x.give(.{ .drop = .{ .n = n, .at = at } });
    }

    /// No thread of it does anything after this, but for those of its connections.
    pub fn stop(x: *Copies) void {
        x.mutex.lockUncancelable(files.io);
        defer x.mutex.unlock(files.io);
        x.stops = true;
        x.more.signal(files.io);
        while (!x.over) x.came.waitUncancelable(files.io, &x.mutex);
    }

    // ---- the thread

    fn work(x: *Copies, root: []const u8) void {
        x.run(root) catch |e| x.tells.dies(x.tells, if (e == error.Failed) x.raisin.why else files.why(e));
        x.mutex.lockUncancelable(files.io);
        defer x.mutex.unlock(files.io);
        x.over = true;
        x.role = .follower;
        x.leader = "";
        for (x.inbox.items) |e| switch (e) {
            .propose => |p| p.state = .lost,
            .read => |r| r.state = .no,
            else => {},
        };
        var it = x.reads.valueIterator();
        while (it.next()) |r| r.*.state = .no;
        for (x.pending.items) |p| p.state = .lost;
        x.came.broadcast(files.io);
    }

    const What = enum { save, append, cut, send, snapshot, commit, role, first, read, message, proposed, plan, no_read, unlike };
    const Said = struct {
        out: []const struct { What, []const u8, u64, u64, ?Msg },
        plan: ?Plan,
        away: []const []const u8,
        ready: []const []const u8,
        least: u64,
        due: i64,
        role: Role,
        leader: []const u8,
        term: u64,
        commit: u64,
    };

    fn run(x: *Copies, root: []const u8) !void {
        const t = try gpa.create(Tools);
        t.* = @import("engine.zig").toolsOf(gpa, root);
        const d = try gpa.create(disk.Disk);
        d.* = .{};
        x.raisin = Raisin.start(t, "cluster", d) catch |e| {
            if (e == error.Failed) {
                x.tells.dies(x.tells, t.why);
                return;
            }
            return e;
        };
        t.rests();
        var arena: std.heap.ArenaAllocator = .init(gpa);
        defer arena.deinit();
        const said = try x.raisin.get(Said, arena.allocator(), "start", .{ x.name, x.silence, seed(), clock(), x.log.term, x.log.vote, try x.runs(arena.allocator()), x.log.base.n, x.log.base.term, x.log.last(), Raw{ .text = try x.membersIn(arena.allocator()) }, x.agreed });
        var due = said.due;
        while (true) {
            _ = arena.reset(.{ .retain_with_limit = 1 << 20 });
            const a = arena.allocator();
            const events = blk: {
                x.mutex.lockUncancelable(files.io);
                defer x.mutex.unlock(files.io);
                while (x.inbox.items.len == 0 and !x.stops) {
                    const left = due - clock();
                    if (left <= 0) break;
                    x.more.waitTimeout(files.io, &x.mutex, .{ .duration = .{ .raw = .fromMilliseconds(left), .clock = .awake } }) catch break;
                }
                if (x.stops) return;
                const got = try a.dupe(Event, x.inbox.items);
                x.inbox.clearRetainingCapacity();
                break :blk got;
            };
            due = try x.happened(a, events);
            for (events) |e| if (e == .message) {
                e.message.arena.deinit();
                gpa.destroy(e.message.arena);
            };
        }
    }

    // The log's, as raft.ray has them.
    fn runs(x: *Copies, a: Allocator) ![]const [2]u64 {
        var out: std.ArrayList([2]u64) = .empty;
        for (x.log.entries.items, x.log.base.n + 1..) |e, n| {
            if (out.items.len == 0 or out.items[out.items.len - 1][1] != e.term) try out.append(a, .{ n, e.term });
        }
        return out.items;
    }

    // [[entry, members], ...]
    fn membersIn(x: *Copies, a: Allocator) ![]const u8 {
        var out: std.ArrayList(u8) = .empty;
        try out.print(a, "[[{d},{f}]", .{ x.log.base.n, std.json.fmt(try copiesOf(a, x.log.base.members), .{}) });
        for (x.log.entries.items, x.log.base.n + 1..) |e, n| if (e.kind == .members) try out.print(a, ",[{d},{f}]", .{ n, std.json.fmt(try copiesOf(a, e.text), .{}) });
        try out.append(a, ']');
        return out.items;
    }

    fn copiesOf(a: Allocator, plan: []const u8) !Members {
        const p = try std.json.parseFromSliceLeaky(Plan, a, plan, .{});
        var out = p.copies;
        for (p.shadows) |n| try out.map.put(a, n, .hears);
        return out;
    }

    // Tells raft.ray of events, and does what it says. When it is to be called next.
    fn happened(x: *Copies, a: Allocator, events: []const Event) !i64 {
        var text: std.ArrayList(u8) = .empty;
        try text.append(a, '[');
        for (events, 0..) |e, i| {
            if (i > 0) try text.append(a, ',');
            switch (e) {
                .message => |y| try text.print(a, "[\"receive\",0,\"\",{f}]", .{std.json.fmt(y.m, .{})}),
                .propose => try text.appendSlice(a, "[\"propose\",0,\"\",null]"),
                .read => |r| {
                    x.read_id += 1;
                    try x.reads.put(gpa, x.read_id, r);
                    try text.print(a, "[\"read\",{d},\"\",null]", .{x.read_id});
                },
                .force => try text.appendSlice(a, "[\"force\",0,\"\",null]"),
                .drop => |y| try text.print(a, "[\"drop_through\",{d},\"\",null]", .{y.n}),
                .ask => |y| {
                    // (a move's name is all of it, as JSON)
                    if (y.what == .move) try text.print(a, "[\"move\",0,\"\",{s}]", .{y.name}) //
                    else try text.print(a, "[\"{s}\",{d},{f},null]", .{ @tagName(y.what), y.n, std.json.fmt(y.name, .{}) });
                    gpa.free(y.name);
                },
            }
        }
        try text.append(a, ']');
        const said = try x.raisin.get(Said, a, "go", .{ clock(), Raw{ .text = text.items }, Raw{ .text = x.newPlan() } });
        var y = Doing{ .x = x, .a = a, .events = events };
        try y.do(said);
        for (events) |e| if (e == .drop) try x.dropped(a, e.drop.n, e.drop.at);
        var due = said.due;
        while (y.unsynced) {
            // (another plan may come of what is on disk now)
            try x.log.sync();
            const last = x.log.last();
            try y.sendHeld();
            const then = try x.raisin.get(Said, a, "go", .{ clock(), Raw{ .text = try std.fmt.allocPrint(a, "[[\"written\",{d},\"\",null]]", .{last}) }, Raw{ .text = x.newPlan() } });
            y = .{ .x = x, .a = a, .events = &.{} };
            try y.do(then);
            due = then.due;
        }
        return due;
    }

    // The log's plan, if it is another than when this was called last (only this thread changes it).
    fn newPlan(x: *Copies) []const u8 {
        if (!x.replanned) return "null";
        x.replanned = false;
        return x.plan;
    }

    fn dropped(x: *Copies, a: Allocator, n: u64, now_at: ?u64) !void {
        x.mutex.lockUncancelable(files.io);
        defer x.mutex.unlock(files.io);
        if (n < x.log.base.n or n == x.log.base.n and now_at == null or n > x.agreed) return;
        var at = x.log.base.at;
        var members = x.log.base.members;
        for (x.log.entries.items[0..@intCast(n - x.log.base.n)]) |e| switch (e.kind) {
            .line => at += e.text.len + 1,
            .members => members = try a.dupe(u8, e.text),
            else => {},
        };
        try x.log.drop(n, now_at orelse at, members);
        x.planned();
    }

    // What raft.ray said to do, in its order. What isn't to be said before the log is on
    // disk waits (held): so several things that came together share that.
    const Doing = struct {
        x: *Copies,
        a: Allocator,
        events: []const Event,
        of: usize = 0, // the message that is being received
        proposed: usize = 0, // of events
        unsynced: bool = false,
        first: bool = false, // is it to be on disk before anything is sent?
        held: std.ArrayList(struct { []const u8, Msg }) = .empty,

        fn do(y: *Doing, said: Said) !void {
            const x = y.x;
            var tells = false;
            var members = false;
            var unlike: []const u8 = "";
            {
                x.mutex.lockUncancelable(files.io);
                defer x.mutex.unlock(files.io);
                x.term = said.term;
                for (said.out) |o| {
                    const what, const who, const n, const more, const m = o;
                    switch (what) {
                        .message => y.of = @intCast(n),
                        .save => {
                            try x.log.votes(n, who);
                            y.unsynced = true;
                            y.first = true;
                        },
                        .cut => {
                            try x.log.cut(n);
                            // (another leader's entries come in the place of what this one proposed, and may
                            // count before this is done: they aren't those)
                            while (x.pending.getLastOrNull()) |p| {
                                if (p.n <= n) break;
                                p.state = .lost;
                                _ = x.pending.pop();
                            }
                            tells = true;
                            members = true;
                            y.unsynced = true;
                            y.first = true;
                        },
                        .append => {
                            const from = y.events[y.of].message;
                            for (n..n + more) |k| {
                                const e = from.texts[@intCast(k - from.m.first)];
                                try x.log.add(.{ .term = from.m.termOf(k), .kind = e.kind, .text = e.text });
                            }
                            members = true;
                            y.unsynced = true;
                            y.first = true;
                        },
                        .first => {
                            x.first = n;
                            try x.log.add(.{ .term = said.term, .kind = .nothing, .text = "" });
                            y.unsynced = true;
                        },
                        .plan => {
                            if (std.json.parseFromSliceLeaky(Plan, y.a, x.plan, .{})) |was| {
                                for (said.plan.?.copies.map.keys(), said.plan.?.copies.map.values()) |name, votes| {
                                    if (votes != .hears and (was.copies.map.get(name) orelse votes) == .hears) std.debug.print("raisin: copies: {s} has caught up\n", .{addressOf(name)});
                                }
                            } else |_| {}
                            try x.log.add(.{ .term = more, .kind = .members, .text = try std.fmt.allocPrint(y.a, "{f}", .{std.json.fmt(said.plan.?, .{})}) });
                            members = true;
                            y.unsynced = true;
                        },
                        .proposed => {
                            const p = while (true) {
                                y.proposed += 1;
                                if (y.events[y.proposed - 1] == .propose) break y.events[y.proposed - 1].propose;
                            };
                            if (n > 0) {
                                try x.log.add(.{ .term = more, .kind = p.kind, .text = p.text });
                                y.unsynced = true;
                            }
                            if (!p.kept) {
                                gpa.free(p.text);
                                gpa.destroy(p);
                                continue;
                            }
                            p.n = n;
                            p.state = if (n > 0) .added else .lost;
                            if (n > 0) try x.pending.append(gpa, p);
                            tells = true;
                        },
                        .send => if (y.first) try y.held.append(y.a, .{ who, m.? }) else try x.send(who, m.?),
                        .snapshot => try x.send(who, .{ .kind = "behind", .from = x.name, .term = said.term, .last = x.log.base.n }),
                        .commit => {
                            x.agreed = n;
                            tells = true;
                            var kept: usize = 0;
                            for (x.pending.items) |p| if (p.n > n) {
                                x.pending.items[kept] = p;
                                kept += 1;
                            };
                            x.pending.shrinkRetainingCapacity(kept);
                        },
                        .role => tells = true,
                        .unlike => unlike = who,
                        .read, .no_read => if (x.reads.fetchRemove(n)) |r| {
                            r.value.n = x.agreed;
                            r.value.state = if (what == .read) .yes else .no;
                            tells = true;
                        },
                    }
                }
                if (members) x.planned();
                _ = x.away_in.reset(.retain_capacity);
                const away = try x.away_in.allocator().alloc([]const u8, said.away.len);
                for (away, said.away) |*to, w| to.* = try x.away_in.allocator().dupe(u8, w);
                x.away = away;
                const ready = try x.away_in.allocator().alloc([]const u8, said.ready.len);
                for (ready, said.ready) |*to, w| to.* = try x.away_in.allocator().dupe(u8, w);
                x.ready = ready;
                x.least = if (said.role == .leader) said.least else std.math.maxInt(u64);
                x.role = said.role;
                if (said.role != .leader) {
                    // (raft.ray has forgotten those)
                    for (x.pending.items) |p| p.state = .lost;
                    x.pending.clearRetainingCapacity();
                    var it = x.reads.valueIterator();
                    while (it.next()) |r| r.*.state = .no;
                    x.reads.clearRetainingCapacity();
                }
                if (said.leader.len > 0) x.seen = clock();
                if (!eql(u8, said.leader, x.leader)) x.leader = if (said.leader.len == 0) "" else (try x.peer(said.leader)).name;
                if (tells) x.came.broadcast(files.io);
            }
            if (tells) x.tells.changed(x.tells);
            if (unlike.len > 0) x.tells.behind(x.tells, unlike, true);
        }

        fn sendHeld(y: *Doing) !void {
            y.x.mutex.lockUncancelable(files.io);
            defer y.x.mutex.unlock(files.io);
            for (y.held.items) |h| try y.x.send(h[0], h[1]);
        }
    };

    // ---- the network

    const MANY = 1000; // entries, in a message
    const LARGE = 4 << 20; // about as many bytes
    const WAITING = 64 << 20; // for a copy that is slow

    // (with mutex)
    fn send(x: *Copies, to: []const u8, message: Msg) !void {
        var m = message;
        m.group = x.group;
        var out: std.ArrayList(u8) = .empty;
        errdefer out.deinit(gpa);
        var texts: std.ArrayList(u8) = .empty;
        defer texts.deinit(gpa);
        if (eql(u8, m.kind, "entries") and m.last >= m.first) {
            var n = m.first;
            while (n <= m.last) : (n += 1) {
                if (n - m.first >= MANY or texts.items.len > LARGE) {
                    // (the rest, once it has those)
                    m.last = n - 1;
                    var k = m.members.len;
                    while (k > 0 and m.members[k - 1][0] > m.last) k -= 1;
                    m.members = m.members[0..k];
                    break;
                }
                const e = x.log.get(n);
                try texts.append(gpa, @backingInt(e.kind));
                try number(&texts, e.text.len);
                try texts.appendSlice(gpa, e.text);
            }
        }
        try number(&out, 0);
        const p = try x.peer(to);
        try out.print(gpa, "{f}\n", .{std.json.fmt(m, .{})});
        try out.appendSlice(gpa, texts.items);
        std.mem.writeInt(u32, out.items[0..4], @intCast(out.items.len - 4), .big);
        try p.give(try out.toOwnedSlice(gpa));
    }

    fn peer(x: *Copies, name: []const u8) !*Peer {
        if (x.peers.get(name)) |p| return p;
        const p = try gpa.create(Peer);
        p.* = .{ .x = x, .name = try gpa.dupe(u8, name) };
        try x.peers.put(gpa, p.name, p);
        return p;
    }

    /// Another copy, and the connection on which it is told something.
    const Peer = struct {
        x: *Copies,
        name: []const u8,
        mutex: std.Io.Mutex = .init,
        more: std.Io.Condition = .init,
        frames: std.ArrayList([]const u8) = .empty,
        bytes: usize = 0,
        thread: bool = false,

        fn give(p: *Peer, frame: []const u8) !void {
            p.mutex.lockUncancelable(files.io);
            defer p.mutex.unlock(files.io);
            if (p.bytes > WAITING) return gpa.free(frame); // (it is sent again)
            try p.frames.append(gpa, frame);
            p.bytes += frame.len;
            if (!p.thread) {
                p.thread = true;
                (try std.Thread.spawn(.{ .stack_size = 1 << 20 }, talk, .{p})).detach();
            }
            p.more.signal(files.io);
        }

        fn forget(p: *Peer) void {
            p.mutex.lockUncancelable(files.io);
            defer p.mutex.unlock(files.io);
            for (p.frames.items) |f| gpa.free(f);
            p.frames.clearRetainingCapacity();
            p.bytes = 0;
        }

        fn talk(p: *Peer) void {
            const l = gpa.create(Link) catch return;
            while (!p.x.over) {
                connectTo(l, addressOf(p.name), p.x.key, .raft, groupOf(p.name) orelse p.x.group) catch {
                    p.forget();
                    pause(@min(p.x.silence / 3, 100));
                    continue;
                };
                p.say(l) catch {};
                _ = c.close(l.fd);
                p.forget();
            }
        }

        fn say(p: *Peer, l: *Link) !void {
            while (true) {
                var all: std.ArrayList([]const u8) = .empty;
                defer {
                    for (all.items) |f| gpa.free(f);
                    all.deinit(gpa);
                }
                {
                    p.mutex.lockUncancelable(files.io);
                    defer p.mutex.unlock(files.io);
                    while (p.frames.items.len == 0) {
                        if (p.x.over) return error.Closed;
                        p.more.waitTimeout(files.io, &p.mutex, .{ .duration = .{ .raw = .fromSeconds(1), .clock = .awake } }) catch {};
                    }
                    std.mem.swap(std.ArrayList([]const u8), &all, &p.frames);
                    p.bytes = 0;
                }
                if (isCut()) return error.Closed;
                for (all.items) |f| try l.write(f);
            }
        }
    };

    /// Takes the other servers' connections: called once for each that is accepted at fd.
    pub fn accepted(x: *Copies, fd: c.fd_t) void {
        const t = std.Thread.spawn(.{ .stack_size = 1 << 20 }, listen, .{ x, fd }) catch {
            _ = c.close(fd);
            return;
        };
        t.detach();
    }

    fn listen(x: *Copies, fd: c.fd_t) void {
        defer _ = c.close(fd);
        const l = gpa.create(Link) catch return;
        defer gpa.destroy(l);
        within(fd, 10);
        l.init(fd, x.key, false) catch return;
        var what: [1]u8 = undefined;
        l.readExactly(&what) catch return;
        if (isCut()) return;
        const kind: For = @fromBackingInt(what[0]);
        if (kind != .raft) return x.tells.other(x.tells, kind, l);
        within(fd, 0);
        while (true) x.hear(l) catch return;
    }

    // (see speaker)
    fn hear(x: *Copies, l: *Link) !void {
        var head: [4]u8 = undefined;
        try l.readExactly(&head);
        const arena = try gpa.create(std.heap.ArenaAllocator);
        arena.* = .init(gpa);
        errdefer {
            arena.deinit();
            gpa.destroy(arena);
        }
        const a = arena.allocator();
        const body = try a.alloc(u8, std.mem.readInt(u32, &head, .big));
        try l.readExactly(body);
        if (isCut()) return error.Closed;
        const end = std.mem.indexOfScalar(u8, body, '\n') orelse return error.InvalidArgument;
        const m = try std.json.parseFromSliceLeaky(Msg, a, body[0..end], .{});
        // (this one was of that group until a moment ago)
        if (m.group != 0 and m.group != x.group) return error.Closed;
        if (eql(u8, m.kind, "behind")) {
            // (not if it was said before this copy got the journal, or while it did)
            if (!x.over and x.now().last < m.last) x.tells.behind(x.tells, m.from, false);
            arena.deinit();
            gpa.destroy(arena);
            return;
        }
        var texts: std.ArrayList(Entry) = .empty;
        var at = end + 1;
        while (at < body.len) {
            if (body.len - at < 5) return error.InvalidArgument;
            const kind = std.enums.fromInt(Entry.Kind, body[at]) orelse return error.InvalidArgument;
            const len = std.mem.readInt(u32, body[at + 1 ..][0..4], .big);
            at += 5;
            if (body.len - at < len) return error.InvalidArgument;
            try texts.append(a, .{ .term = 0, .kind = kind, .text = body[at..][0..len] });
            at += len;
        }
        if (eql(u8, m.kind, "entries") and texts.items.len != m.last + 1 -| m.first) return error.InvalidArgument;
        try x.give(.{ .message = .{ .arena = arena, .m = m, .texts = texts.items } });
    }
};

/// Who speaks at fd, if it is another copy's raft.ray.
pub fn speaker(a: Allocator, l: *Link, fd: c.fd_t, key: links.Key) !?[]const u8 {
    try l.init(fd, key, false);
    var head: [5]u8 = undefined;
    try l.readExactly(head[0..1]);
    if (head[0] != @backingInt(For.raft)) return null;
    try l.readExactly(head[1..]);
    const body = try a.alloc(u8, std.mem.readInt(u32, head[1..], .big));
    defer a.free(body);
    try l.readExactly(body);
    const m = try std.json.parseFromSlice(Msg, a, body[0 .. std.mem.indexOfScalar(u8, body, '\n') orelse return null], .{});
    defer m.deinit();
    return try a.dupe(u8, m.value.from);
}

fn number(out: *std.ArrayList(u8), n: usize) !void {
    var b: [4]u8 = undefined;
    std.mem.writeInt(u32, &b, @intCast(n), .big);
    try out.appendSlice(gpa, &b);
}

const Raw = struct {
    text: []const u8,
    pub fn jsonStringify(x: Raw, w: *std.json.Stringify) !void {
        try w.print("{s}", .{x.text});
    }
};

/// The address of a server, of its name in a plan (cluster/servers.ray).
pub fn addressOf(name: []const u8) []const u8 {
    return name[0 .. std.mem.indexOfScalar(u8, name, '#') orelse name.len];
}

/// The group whose process a copy is, if that isn't the group that it is a copy of: HOST:PORT#ID+GROUP (a shadow).
pub fn groupOf(name: []const u8) ?u16 {
    const at = std.mem.lastIndexOfScalar(u8, name, '+') orelse return null;
    return std.fmt.parseInt(u16, name[at + 1 ..], 10) catch null;
}

/// Which copies this process is one of: a server's, a group's (its number), or, for the server in front of
/// groups, those of the list of the servers.
pub var own_group: u16 = 0;

/// Connects to the server at name (HOST:PORT), and says what for.
pub fn connect(l: *Link, name: []const u8, key: links.Key, what: For) !void {
    return connectTo(l, name, key, what, own_group);
}

/// ... at another group than this one's. (Which one is said first, for all to see: the server in front
/// hands the connection on.)
pub fn connectTo(l: *Link, name: []const u8, key: links.Key, what: For, group: u16) !void {
    if (isCut()) return error.Closed;
    const fd = try dial(name, 2000);
    errdefer _ = c.close(fd);
    within(fd, 10);
    const to = [2]u8{ @intCast(group >> 8), @intCast(group & 255) };
    if (c.send(fd, &to, 2, c.MSG.NOSIGNAL) != 2) return error.Closed;
    try l.init(fd, key, true);
    try l.write(&.{@backingInt(what)});
}

/// How long to wait at most, in seconds, for a read or a write (0: for ever).
pub fn within(fd: c.fd_t, seconds: u32) void {
    const t = c.timeval{ .sec = @intCast(seconds), .usec = 0 };
    for ([_]u32{ c.SO.RCVTIMEO, c.SO.SNDTIMEO }) |o| _ = c.setsockopt(fd, c.SOL.SOCKET, o, &t, @sizeOf(c.timeval));
}

fn dial(address: []const u8, ms: c_int) !c.fd_t {
    var arena: std.heap.ArenaAllocator = .init(gpa);
    defer arena.deinit();
    const a = arena.allocator();
    const colon = std.mem.lastIndexOfScalar(u8, address, ':') orelse return error.InvalidArgument;
    const host = try a.dupeSentinel(u8, std.mem.trim(u8, address[0..colon], "[]"), 0);
    const port = try a.dupeSentinel(u8, address[colon + 1 ..], 0);
    var hints = std.mem.zeroes(c.addrinfo);
    hints.socktype = c.SOCK.STREAM;
    var found: ?*c.addrinfo = null;
    if (@backingInt(c.getaddrinfo(host, port, &hints, &found)) != 0) return error.Closed;
    defer c.freeaddrinfo(found.?);
    var it = found;
    while (it) |x| : (it = x.next) {
        const fd = c.socket(@intCast(x.family), c.SOCK.STREAM | c.SOCK.NONBLOCK | c.SOCK.CLOEXEC, 0);
        if (fd < 0) continue;
        const on: c_int = 1;
        _ = c.setsockopt(fd, c.IPPROTO.TCP, c.TCP.NODELAY, &on, @sizeOf(c_int));
        var ok = c.connect(fd, x.addr.?, x.addrlen) == 0;
        if (!ok and c.errno(-1) == .INPROGRESS) {
            var p = [_]c.pollfd{.{ .fd = fd, .events = c.POLL.OUT, .revents = 0 }};
            var why: c_int = 1;
            var len: c.socklen_t = @sizeOf(c_int);
            ok = c.poll(&p, 1, ms) == 1 and c.getsockopt(fd, c.SOL.SOCKET, c.SO.ERROR, &why, &len) == 0 and why == 0;
        }
        if (ok) {
            const flags = c.fcntl(fd, c.F.GETFL, @as(c_int, 0));
            _ = c.fcntl(fd, c.F.SETFL, flags & ~@as(c_int, @bitCast(c.O{ .NONBLOCK = true })));
            return fd;
        }
        _ = c.close(fd);
    }
    return error.Closed;
}

/// For tests: is this server cut off from the others? (RAISIN_CUT names a
/// file: it is for as long as that is there.)
pub fn isCut() bool {
    return if (files.env("RAISIN_CUT")) |path| files.exists(path) else false;
}

pub fn clock() i64 {
    return @intCast(@divFloor(std.Io.Clock.awake.now(files.io).nanoseconds, std.time.ns_per_ms));
}

pub fn pause(ms: u32) void {
    std.Io.sleep(files.io, .fromMilliseconds(ms), .awake) catch {};
}

fn seed() u32 {
    var b: [4]u8 = undefined;
    files.io.random(&b);
    return std.mem.readInt(u32, &b, .big) >> 1;
}
