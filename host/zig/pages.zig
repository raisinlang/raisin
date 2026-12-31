//! Threads that make pages beside the program's: each runs serve/main.ray in a V8 of its own.
//! Those of readers.zig have the server's state too; those of groups.zig, in front of groups,
//! ask these for what a page shows.
const std = @import("std");
const files = @import("files.zig");
const disk = @import("disk.zig");
const web = @import("web.zig");
const auth = @import("auth.zig");
const Site = @import("site.zig").Site;
const engine = @import("engine.zig").own;
const Tools = @import("engine.zig").Tools;
const Raisin = @import("system.zig").Raisin;

const Allocator = std.mem.Allocator;
const gpa = std.heap.c_allocator;
const eql = std.mem.eql;

/// What one of the threads is to do.
pub const Job = struct {
    does: *const fn (*Job, *Maker) void,
    done: std.Io.Event = .unset,
    waits: bool = true, // does somebody wait for it? (else it is gone once done)
};

/// One of the threads.
pub const Maker = struct {
    asked: Raisin.Asked = .{ .answer = answer, .leaves = leaves, .print = print },
    pool: *Pool,
    n: usize, // which one, from 0
    ray: *Raisin = undefined,
    disk: disk.Disk = .{},

    fn answer(x: *Raisin.Asked, a: Allocator, q: []const u8, arg: []const u8) anyerror!?[]const u8 {
        const m: *Maker = @alignCast(@fieldParentPtr("asked", x));
        const p = m.pool;
        return switch (try p.answer(p, m, a, q, arg)) {
            .said => |s| s,
            .none => null,
            .unknown => switch (try general(a, p.signer, p.fixed, p.site, q, arg)) {
                .said => |s| s,
                .none => null,
                .unknown => {
                    x.why = "a page asked for what isn't there for it";
                    return error.Failed;
                },
            },
        };
    }

    fn leaves(_: *Raisin.Asked) bool {
        return true;
    }

    fn print(_: *Raisin.Asked, _: []const u8) void {} // (the program's own thread prints it)
};

pub const Said = union(enum) { said: []const u8, none, unknown };

/// What serve/host.ray asks that is the same for all.
pub fn general(a: Allocator, signer: *const auth.Signer, fixed: ?f64, site: ?*const Site, q: []const u8, arg: []const u8) !Said {
    const Question = enum { now, is_file, list_dir, hash_password, check_password, sign, unsign };
    const which = std.meta.stringToEnum(Question, q) orelse return .unknown;
    if (which == .is_file or which == .list_dir) if (site) |x| if (x.owns(arg)) {
        if (which == .is_file) return .{ .said = if (x.read(arg) != null) "1" else "0" };
        return if (try x.list(a, arg)) |names| .{ .said = names } else .none;
    };
    const nl = std.mem.indexOfScalar(u8, arg, '\n') orelse arg.len;
    return .{ .said = switch (which) {
        .now => try std.fmt.allocPrint(a, "{d}", .{fixed orelse @as(f64, @floatFromInt(files.now())) / 1e9}),
        .is_file => if (files.stat(arg)) |st| (if (st.kind == .file) "1" else "0") else "0",
        .list_dir => blk: {
            const names = files.list(a, arg) catch return .none;
            var out: std.ArrayList(u8) = .empty;
            for (names) |n| try out.print(a, "{s}\n", .{n.name});
            break :blk out.items;
        },
        .hash_password => try auth.hash(a, arg),
        .check_password => if (auth.check(a, arg[@min(nl + 1, arg.len)..], arg[0..nl])) "1" else "0",
        .sign => try signer.sign(a, arg),
        .unsign => (try signer.unsign(a, arg)) orelse return .none,
    } };
}

/// A page, of what serve.ray's handle gave (got) and its body, in memory of a's. null: it is a question
/// for a prompt, asks.
pub fn answerOf(a: Allocator, got: []const u8, body: []const u8, asks: *[]const u8) !?web.Answer {
    const x = try std.json.parseFromSliceLeaky(struct { status: u16, headers: std.json.ArrayHashMap([]const u8) }, a, got, .{ .allocate = .alloc_always });
    if (x.status == 0) {
        asks.* = x.headers.map.get("ask") orelse return error.InvalidArgument;
        return null;
    }
    var headers: std.ArrayList(web.Header) = .empty;
    var it = x.headers.map.iterator();
    while (it.next()) |h| {
        var lines = std.mem.splitScalar(u8, h.value_ptr.*, '\n'); // (several headers: a line each)
        while (lines.next()) |l| try headers.append(a, .{ .name = h.key_ptr.*, .value = l });
    }
    std.mem.sort(web.Header, headers.items, {}, struct {
        fn less(_: void, p: web.Header, q: web.Header) bool {
            return std.mem.lessThan(u8, p.name, q.name);
        }
    }.less);
    return .{ .status = x.status, .headers = headers.items, .body = try a.dupe(u8, body) };
}

pub const Pool = struct {
    root: []const u8, // raisin's directory
    signer: *const auth.Signer,
    fixed: ?f64, // --now
    site: ?*const Site = null, // a native server's
    /// What serve/host.ray asks that isn't the same for all.
    answer: *const fn (*Pool, *Maker, Allocator, q: []const u8, arg: []const u8) anyerror!Said,
    /// ... and what each does first, once Raisin runs.
    ready: ?*const fn (*Pool, *Maker) anyerror!void = null,
    mutex: std.Io.Mutex = .init,
    more: std.Io.Condition = .init,
    jobs: std.ArrayList(*Job) = .empty,
    stops: bool = false,
    began: usize = 0,
    came: std.Io.Condition = .init,
    why: []const u8 = "", // of one that didn't start

    /// Starts n threads. error.Failed: why.
    pub fn start(p: *Pool, n: usize) !void {
        for (0..n) |i| {
            const m = try gpa.create(Maker);
            m.* = .{ .pool = p, .n = i };
            (try std.Thread.spawn(.{ .stack_size = engine.STACK + (2 << 20) }, work, .{m})).detach();
        }
        p.lock();
        defer p.unlock();
        while (p.began < n) p.came.waitUncancelable(files.io, &p.mutex);
        if (p.why.len > 0) return error.Failed;
    }

    fn lock(p: *Pool) void {
        p.mutex.lockUncancelable(files.io);
    }

    fn unlock(p: *Pool) void {
        p.mutex.unlock(files.io);
    }

    /// Has one of the threads do it.
    pub fn give(p: *Pool, j: *Job) void {
        p.lock();
        defer p.unlock();
        p.jobs.append(gpa, j) catch @panic("no memory");
        p.more.signal(files.io);
    }

    /// ... and waits for that.
    pub fn do(p: *Pool, j: *Job) void {
        p.give(j);
        j.done.waitUncancelable(files.io);
    }

    fn begin(m: *Maker) !void {
        const p = m.pool;
        const t = try gpa.create(Tools);
        t.* = @import("engine.zig").toolsOf(gpa, p.root);
        m.asked.site = p.site;
        m.ray = Raisin.startWith(t, "serve", &m.disk, &m.asked) catch |e| {
            p.lock();
            defer p.unlock();
            p.why = if (e == error.Failed) t.why else files.why(e);
            return e;
        };
        if (p.ready) |f| f(p, m) catch |e| {
            p.lock();
            defer p.unlock();
            p.why = if (e == error.Failed) m.ray.why else files.why(e);
            return e;
        };
    }

    fn work(m: *Maker) void {
        const p = m.pool;
        const fine = if (begin(m)) |_| true else |_| false;
        p.lock();
        p.began += 1;
        p.came.signal(files.io);
        p.unlock();
        if (!fine) return;
        while (true) {
            p.lock();
            while (p.jobs.items.len == 0) p.more.waitUncancelable(files.io, &p.mutex);
            const j = p.jobs.orderedRemove(0);
            p.unlock();
            const waits = j.waits;
            j.does(j, m);
            if (waits) j.done.set(files.io);
        }
    }
};
