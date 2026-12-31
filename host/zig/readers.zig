//! Pages answered on several cores (--readers=N; EXTENSIONS.md, "Several cores"; design/load.md,
//! "Pages on every core").
//!
//! Without it, the program's thread answers a page between two events. Here N more threads
//! (pages.zig) keep the server's state too: each is given what the program printed, in order, when
//! it is next asked for a page. So a page holds up no event, and no other page, and shows all that
//! was answered when it was asked for.
//!
//! A component that a page asks (`orders_of("ann")`) is answered by the program, whose state may be
//! further than the page's. Then the page is made by the program's thread, as is all that isn't only read.
const std = @import("std");
const files = @import("files.zig");
const web = @import("web.zig");
const pages = @import("pages.zig");
const auth = @import("auth.zig");

const Allocator = std.mem.Allocator;
const gpa = std.heap.c_allocator;
const eql = std.mem.eql;
const starts = std.mem.startsWith;
const Texts = std.ArrayList([]const u8);

/// How many events a reader may be behind before it takes them though no page is asked for.
const FAR = 1000;
/// About how many bytes it is given at a time.
const MANY = 1 << 20;

/// Lines that only ask a component.
pub fn asks(line: []const u8) bool {
    return starts(u8, line, ".ask ") and std.mem.indexOfScalar(u8, line, '\n') == null;
}

pub const Readers = struct {
    pool: pages.Pool,
    /// Has the program's thread say what the program prints for a line that asks a component, if it is
    /// at that moment still: null: it isn't.
    ask: *const fn (*Readers, Allocator, line: []const u8, Moment) ?[]const u8,
    states: []State,

    mutex: std.Io.Mutex = .init,
    change: std.Io.Condition = .init,
    now: Moment = .{},
    ready: bool = false, // has the program started?
    conf: []const u8 = "", // what serve.ray was started with then
    began: Texts = .empty, // what the program printed as it started
    heard: Texts = .empty, // ... since, but for what every reader has
    owed: bool = false, // is there something that was answered, and isn't in heard yet?

    /// How far the program is: which of its runs (a rollback begins another), and how much it printed.
    pub const Moment = struct { run: u32 = 0, at: u64 = 0 };

    const State = struct {
        now: Moment = .{}, // what it has
        starting: usize = 0, // while it starts: how much of began it was given
        busy: bool = false, // is it to catch up?
        gone: bool = false, // it failed
    };

    pub fn start(root: []const u8, n: usize, signer: *const auth.Signer, fixed: ?f64, site: ?*const @import("site.zig").Site, ask: @FieldType(Readers, "ask")) !*Readers {
        const r = try gpa.create(Readers);
        r.* = .{ .pool = .{ .root = root, .signer = signer, .fixed = fixed, .site = site, .answer = answer }, .ask = ask, .states = try gpa.alloc(State, n) };
        @memset(r.states, .{});
        try r.pool.start(n);
        return r;
    }

    fn lock(r: *Readers) void {
        r.mutex.lockUncancelable(files.io);
    }

    fn unlock(r: *Readers) void {
        r.mutex.unlock(files.io);
    }

    fn clear(all: *Texts, n: usize) void {
        for (all.items[0..n]) |t| gpa.free(t);
        std.mem.copyForwards([]const u8, all.items, all.items[n..]);
        all.shrinkRetainingCapacity(all.items.len - n);
    }

    // ---- the program's thread

    /// The program is about to be started.
    pub fn starts_(r: *Readers) void {
        r.lock();
        defer r.unlock();
        r.now = .{ .run = r.now.run + 1 };
        r.ready = false;
        clear(&r.began, r.began.items.len);
        clear(&r.heard, r.heard.items.len);
    }

    /// It was, with conf. The readers follow, while the server answers.
    pub fn started(r: *Readers, conf: []const u8) !void {
        {
            r.lock();
            defer r.unlock();
            gpa.free(r.conf);
            r.conf = try gpa.dupe(u8, conf);
            r.ready = true;
        }
        for (0..r.states.len) |_| r.catchUp();
    }

    /// What the program printed.
    pub fn said(r: *Readers, text: []const u8) !void {
        var late = false;
        {
            r.lock();
            defer r.unlock();
            if (r.ready and (text.len == 0 or starts(u8, text, "%serve sync ") and std.mem.indexOfScalar(u8, text, '\n') == null)) return; // (nothing but its end)
            try (if (r.ready) &r.heard else &r.began).append(gpa, try gpa.dupe(u8, text));
            if (!r.ready) return;
            r.now.at += 1;
            for (r.states) |*x| if (!x.gone and !x.busy and r.now.at -| x.now.at >= FAR) {
                x.busy = true;
                late = true;
            };
        }
        if (late) r.catchUp();
    }

    /// Something that wasn't told yet may be answered from now on; or all was told.
    pub fn owes(r: *Readers, on: bool) void {
        r.lock();
        defer r.unlock();
        if (r.owed == on) return;
        r.owed = on;
        if (!on) r.change.broadcast(files.io);
    }

    pub fn moment(r: *Readers) Moment {
        r.lock();
        defer r.unlock();
        return r.now;
    }

    // ---- others

    const Catch = struct { job: pages.Job = .{ .does = does, .waits = false }, r: *Readers };

    // Has one that has nothing to do take in what was printed.
    fn catchUp(r: *Readers) void {
        const x = gpa.create(Catch) catch return;
        x.* = .{ .r = r };
        r.pool.give(&x.job);
    }

    fn does(j: *pages.Job, m: *pages.Maker) void {
        const x: *Catch = @fieldParentPtr("job", j);
        defer gpa.destroy(x);
        _ = x.r.follow(m);
    }

    pub const Got = struct { value: []const u8, body: []const u8, at: Moment };

    const Call = struct {
        job: pages.Job = .{ .does = calls },
        r: *Readers,
        a: Allocator,
        name: []const u8,
        args: []const u8, // JSON
        got: ?Got = null,
    };

    /// Has a reader call a function of serve/main.ray's that only reads, with args, which are written as
    /// JSON. null: the program's thread has to.
    pub fn call(r: *Readers, a: Allocator, name: []const u8, args: anytype) !?Got {
        {
            r.lock();
            defer r.unlock();
            for (r.states) |x| {
                if (!x.gone and x.now.run == r.now.run) break;
            } else return null; // (none has started yet)
        }
        var x = Call{ .r = r, .a = a, .name = name, .args = try std.fmt.allocPrint(a, "{f}", .{std.json.fmt(args, .{ .emit_strings_as_arrays = false })}) };
        r.pool.do(&x.job);
        return x.got;
    }

    const Raw = struct {
        text: []const u8,
        pub fn jsonStringify(x: Raw, w: *std.json.Stringify) !void {
            try w.print("{s}", .{x.text});
        }
    };

    fn calls(j: *pages.Job, m: *pages.Maker) void {
        const x: *Call = @fieldParentPtr("job", j);
        const r = x.r;
        if (!r.follow(m)) return;
        // (if it can't, the program's thread says why)
        const got = m.ray.callWith(x.name, x.args) catch return;
        r.lock();
        const now = r.states[m.n].now;
        r.unlock();
        x.got = .{ .value = x.a.dupe(u8, got) catch return, .body = x.a.dupe(u8, m.ray.body) catch return, .at = now };
    }

    // ---- a reader

    // Takes in all that was printed until now. false: it can't.
    fn follow(r: *Readers, m: *pages.Maker) bool {
        const x = &r.states[m.n];
        const fine = r.hear(m, x) catch |e| blk: {
            std.debug.print("raisin: one of --readers has ended: {s}\n", .{if (e == error.Failed) m.ray.why else files.why(e)});
            r.lock();
            x.gone = true;
            r.unlock();
            break :blk false;
        };
        r.lock();
        x.busy = false;
        r.unlock();
        return fine;
    }

    fn hear(r: *Readers, m: *pages.Maker, x: *State) !bool {
        var arena: std.heap.ArenaAllocator = .init(gpa);
        defer arena.deinit();
        const a = arena.allocator();
        r.lock();
        while (r.owed) r.change.waitUncancelable(files.io, &r.mutex);
        if (!r.ready or x.gone) {
            r.unlock();
            return false;
        }
        const upTo = r.now;
        if (x.now.run != upTo.run) {
            const conf = a.dupe(u8, r.conf) catch |e| {
                r.unlock();
                return e;
            };
            x.starting = 0;
            x.now = .{ .run = upTo.run };
            r.unlock();
            if (m.ray.callWith("start", try std.mem.concat(a, u8, &.{ "[", conf, "]" }))) |_| {} else |e| {
                r.lock();
                defer r.unlock();
                if (r.now.run == upTo.run) return e;
                x.now = .{}; // (another run began meanwhile)
                return false;
            }
            r.lock();
        }
        while (x.now.at < upTo.at) {
            if (r.now.run != upTo.run) break;
            _ = arena.reset(.retain_capacity);
            var text: std.ArrayList(u8) = .empty;
            const from: usize = @intCast(r.heard.items.len - (r.now.at - x.now.at));
            var n: usize = 0;
            for (r.heard.items[from..]) |t| {
                if (text.items.len + t.len > MANY and n > 0) break;
                text.print(a, "{s}{s}", .{ if (n > 0) "\n" else "", t }) catch |e| {
                    r.unlock();
                    return e;
                };
                n += 1;
            }
            r.unlock();
            _ = try m.ray.tell("hear", "", text.items);
            r.lock();
            x.now.at += n;
        }
        defer r.unlock();
        if (r.now.run != upTo.run) return false;
        r.forget();
        return true;
    }

    // Drops what every reader has. (With mutex.)
    fn forget(r: *Readers) void {
        var least = r.now.at;
        for (r.states) |x| if (!x.gone) {
            if (x.now.run != r.now.run or x.starting < r.began.items.len) return;
            least = @min(least, x.now.at);
        };
        clear(&r.began, r.began.items.len);
        for (r.states) |*x| x.starting = 0;
        clear(&r.heard, r.heard.items.len - @as(usize, @intCast(r.now.at - least)));
    }

    // What its page asks.
    fn answer(p: *pages.Pool, m: *pages.Maker, a: Allocator, q: []const u8, arg: []const u8) anyerror!pages.Said {
        const r: *Readers = @alignCast(@fieldParentPtr("pool", p));
        const x = &r.states[m.n];
        if (eql(u8, q, "spawn")) return .{ .said = "" }; // (the program runs)
        if (!eql(u8, q, "converse")) return .unknown;
        r.lock();
        if (x.starting < r.began.items.len and x.now.run == r.now.run) {
            defer r.unlock();
            x.starting += 1;
            return .{ .said = try a.dupe(u8, r.began.items[x.starting - 1]) };
        }
        const now = x.now;
        r.unlock();
        // (UNTIL, .ask ..., .echo UNTIL)
        const nl = std.mem.indexOfScalar(u8, arg, '\n') orelse return .none;
        const rest = arg[nl + 1 ..];
        const line = rest[0 .. std.mem.indexOfScalar(u8, rest, '\n') orelse rest.len];
        if (!asks(line)) return .none;
        const got = r.ask(r, a, line, now) orelse return .none;
        return .{ .said = try std.mem.concat(a, u8, &.{ got, arg[0..nl] }) };
    }
};
