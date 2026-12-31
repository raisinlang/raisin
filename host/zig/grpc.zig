//! gRPC for `raisin serve` (EXTENSIONS.md, "gRPC"): what the program serves
//! and calls, and how requests and answers become its input and output, is
//! serve/grpc.ray's; here are the requests that wait, the calls that are made,
//! health checks and stopping. The transport is h2.zig, the messages proto.zig's.
//! As host/zig/grpc.zig, calls.go and stop.go, for a server alone.
//!
//! All but what is said to be is done by the thread of the program (serve.zig's work).
const std = @import("std");
const files = @import("files.zig");
const h2 = @import("h2.zig");
const proto = @import("proto.zig");
const divide = @import("divide.zig");
const keys_ = @import("keys.zig");
const Keys = keys_.Keys;
const Serve = @import("serve.zig").Serve;
const CallLog = @import("calls.zig").CallLog;
const Made = @import("calls.zig").Made;
const Passer = @import("pass.zig").Passer;

const Allocator = std.mem.Allocator;
const Value = std.json.Value;
const gpa = std.heap.c_allocator;
const eql = std.mem.eql;
const Status = h2.Status;

pub const HEALTH = "/grpc.health.v1.Health/";

// How many requests one call of the program is for at most, and about how long it
// may take: their answers all wait for its end.
const TOGETHER = 64;
const LONGEST = 5 * std.time.ns_per_ms;

pub const Target = struct { service: []const u8, to: h2.Target }; // service: "" for any

/// A request that waits for the program, or for its answer.
const Request = struct {
    stream: *h2.Stream, // held
    arena: std.heap.ArenaAllocator,
    method: *const proto.Method,
    fields: []proto.Pair,
    began: i64, // when it came, in ns
    until: i64, // it fails then (h2.clock's)
    key: []const u8 = "", // among waiting, once the program has it
    id: Value = .null,
    left: bool = false, // the client did
    data: []const u8 = "", // as it came, if another copy may have to answer it
};

/// A call to another server, until it is over.
const Call = struct {
    g: *Grpc,
    arena: std.heap.ArenaAllocator,
    made: Made,
    method: *const proto.Method,
    data: []const u8 = "", // the request
    target: *h2.Target = undefined,
    until: ?i64,
    // with g.mutex:
    stream: ?*h2.Stream = null, // held
    over: bool = false, // it isn't waited for any more
    again: bool = false, // it was made twice, as the first server didn't look at it
    // of its own connection's thread:
    reply: ?[]proto.Pair = null, // the answer, but a stream's
};

// What the other threads have for the program's.
const Said = union(enum) {
    came: *Request,
    left: *h2.Stream, // held: the client of a request
    told: struct { call: *Call, fields: []proto.Pair, arena: std.heap.ArenaAllocator }, // a stream's message
    over: struct { call: *Call, status: Status, arena: std.heap.ArenaAllocator },
    again: *Call,
    unwanted: *Call, // it has its stream, but was given up
    stopping, // the streams end
};

pub const Grpc = struct {
    s: *Serve,
    pool: proto.Pool = .{ .methods = &.{} },
    targets: []Target,
    timeout: u64, // ms
    uncalled: bool, // calls aren't made, but fail (--mode=play)
    calls: ?CallLog, // null: no journal
    server: ?h2.Server = null,
    handler: h2.Handler = .{ .event = requestEvent },
    caller: h2.Handler = .{ .event = callEvent },
    /// If there are several copies of the server: has the one that leads answer.
    passer: ?*Passer = null,
    told_over: std.ArrayList([]const u8) = .empty, // calls (their keys) that the next line is the reply of, as another leads

    // the methods by path; with `naming`, as a rollback may change them
    naming: std.Io.Mutex = .init,
    served: std.StringHashMapUnmanaged(*const proto.Method) = .empty,
    named: std.StringHashMapUnmanaged(*const proto.Method) = .empty, // those served and called, by name
    quick: std.StringHashMapUnmanaged(void) = .empty, // the methods whose requests may be given as text (serve/grpc.ray's now)
    tells: std.StringHashMapUnmanaged(void) = .empty, // the inputs that the program reads

    waiting: std.StringHashMapUnmanaged(std.ArrayList(*Request)) = .empty, // (several: a request repeated, `take a M_request on unique id`)
    of: std.AutoHashMapUnmanaged(*h2.Stream, *Request) = .empty,
    open: std.AutoArrayHashMapUnmanaged(*Call, void) = .empty,
    current: ?*Request = null, // the one that is being given the program alone
    each: i96 = 0, // about how long a request takes
    looked: i64 = 0, // when it last looked for what has waited too long

    mutex: std.Io.Mutex = .init,
    said: std.ArrayList(Said) = .empty,
    noted: bool = false, // does the program's thread know that there is some?
    busy: std.atomic.Value(usize) = .init(0), // requests (but streams) not answered yet, and calls

    health: Health = .{},

    // ---- its start

    /// The methods of a descriptor set (its bytes), as serve/grpc.ray's plan takes them.
    pub const Shown = struct { name: []const u8, path: []const u8, service: []const u8, streaming: bool, client_streaming: bool };

    pub fn read(g: *Grpc, a: Allocator, set: []const u8) ![]Shown {
        g.pool = proto.Pool.init(a, set) catch |e| return if (e == error.OutOfMemory) e else error.Failed;
        const out = try a.alloc(Shown, g.pool.methods.len);
        for (out, g.pool.methods) |*to, m| to.* = .{ .name = m.name, .path = m.path, .service = m.service, .streaming = m.streaming, .client_streaming = m.client_streaming };
        return out;
    }

    /// Takes over what plan gave.
    pub fn follow(g: *Grpc, plan: Value) !void {
        g.lockNames();
        defer g.naming.unlock(files.io);
        g.served.clearRetainingCapacity();
        g.named.clearRetainingCapacity();
        for ([_][]const u8{ "served", "called" }) |role| for (list(plan.object.get(role))) |x| {
            const path = x.object.get("path").?.string;
            const m = for (g.pool.methods) |*m| {
                if (eql(u8, m.path, path)) break m;
            } else continue;
            try g.named.put(gpa, m.name, m);
            if (eql(u8, role, "served")) try g.served.put(gpa, m.path, m);
        };
        for ([_]struct { []const u8, *std.StringHashMapUnmanaged(void) }{ .{ "quick", &g.quick }, .{ "reads", &g.tells } }) |x| {
            x[1].clearRetainingCapacity();
            for (list(plan.object.get(x[0]))) |n| try x[1].put(gpa, try gpa.dupe(u8, n.string), {});
        }
    }

    /// The services that the program has.
    pub fn services(g: *Grpc, a: Allocator) ![]const []const u8 {
        var all: std.ArrayList([]const u8) = .empty;
        var it = g.served.valueIterator();
        while (it.next()) |m| try all.append(a, m.*.service);
        return all.items;
    }

    /// The program has started. first: not after a rollback, or an upgrade.
    pub fn setup(g: *Grpc, plan: Value, first: bool) !void {
        var arena: std.heap.ArenaAllocator = .init(gpa);
        defer arena.deinit();
        const a = arena.allocator();
        const res = try g.ask(a, "setup", .{plan});
        if (g.calls) |*log| {
            g.told_over.clearRetainingCapacity();
            var calls: std.ArrayList(Made) = .empty;
            for (list(res)) |c| try calls.append(a, .{ .name = text(at(c, 0)), .id = at(c, 1), .value = at(c, 2) });
            const cut = try log.begin(a, calls.items);
            // (those that ended with the server that made them. Of several, the one that leads sees to that: lead)
            if (first and (g.passer == null or g.s.leading)) for (cut) |c| {
                if (!g.named.contains(c.name)) { // (the program calls it no more)
                    g.isOver(a, try c.key(a), false);
                    continue;
                }
                const why = Status{ .code = .UNAVAILABLE, .message = "the server stopped before the reply came: the call may have been made or not" };
                try g.reply(a, c, &.{}, why, true);
            };
        }
        g.health.knows(try g.services(a), true);
        if (g.passer == null or g.s.leading) g.after(); // (calls startup makes)
    }

    // ---- of several copies of a server (cluster.zig)

    // A call is over. told: the program is given that next.
    fn isOver(g: *Grpc, a: Allocator, key: []const u8, told: bool) void {
        const log = &(g.calls orelse return);
        log.over(a, key, told);
        if (g.passer) |p| {
            const note = std.mem.concat(a, u8, &.{ if (told) "+" else "-", key }) catch return;
            _ = p.k.copies.?.propose(.over, note, false) catch {};
        }
    }

    /// The copy that leads noted that. One that is told of with the next line counts with that.
    pub fn follows(g: *Grpc, a: Allocator, note: ?[]const u8) void {
        const log = &(g.calls orelse return);
        const text_ = note orelse {
            for (g.told_over.items) |k| {
                log.over(a, k, false);
                gpa.free(k);
            }
            g.told_over.clearRetainingCapacity();
            return;
        };
        if (text_[0] == '+') g.told_over.append(gpa, gpa.dupe(u8, text_[1..]) catch return) catch {} else log.over(a, text_[1..], false);
    }

    /// This copy leads no more: whoever waits is told so, and the calls are the next one's.
    pub fn yield(g: *Grpc) void {
        while (true) {
            var it = g.of.valueIterator();
            const r = (it.next() orelse break).*;
            g.finish(r, null, .{ .code = .UNAVAILABLE, .message = "the copy of the server that led leads no more: it may have taken this, or not" });
        }
        while (g.open.count() > 0) g.leave(g.open.keys()[0]);
        _ = g.s.call("grpc.forget_all", .{}) catch {};
    }

    /// By the program's thread, once its group was divided: whoever waits for what the other half has now is told so, and the calls that the program
    /// doesn't have any more are over.
    pub fn apart(g: *Grpc, x: *const divide.Split, keys: ?*const Keys) !void {
        var arena: std.heap.ArenaAllocator = .init(gpa);
        defer arena.deinit();
        const a = arena.allocator();
        if (keys) |k| if (x.mine == 0) {
            const all = try a.alloc(*Request, g.of.count());
            var it = g.of.valueIterator();
            for (all) |*to| to.* = it.next().?.*;
            for (all) |r| if (try goes(a, r, x, k)) g.finish(r, null, .{ .code = .UNAVAILABLE, .message = "the group was divided: another has that now, which may have taken this, or not" });
        };
        if (g.calls) |*log| {
            var has: std.StringHashMapUnmanaged(void) = .empty;
            for (list(try g.ask(a, "calls", .{}))) |c| try has.put(a, try (Made{ .name = text(at(c, 0)), .id = at(c, 1), .value = at(c, 2) }).key(a), {});
            for (try a.dupe([]const u8, log.open.keys())) |k| if (!has.contains(k)) log.over(a, k, false);
            for (try a.dupe(*Call, g.open.keys())) |c| if (!has.contains(try c.made.key(a))) g.leave(c);
        }
    }

    fn goes(a: Allocator, r: *const Request, x: *const divide.Split, k: *const Keys) !bool {
        switch (k.place(r.method)) {
            .one => |y| {
                const related = keys_.has(r.method, k.related);
                const own = keys_.has(r.method, y.field) orelse return false;
                const values = proto.plain(a, r.method.input, r.data, if (related) |z| &.{ own, z } else &.{own}) catch return false;
                return x.half(y.of, k.keys[y.of].field, values[0], if (related != null) values[1] else "");
            },
            .every => return true, // (from here on others have some of that)
            else => return false,
        }
    }

    // ---- what it asks of serve/grpc.ray

    fn ask(g: *Grpc, a: Allocator, comptime name: []const u8, args: anytype) !Value {
        return parse(a, try g.s.call("grpc." ++ name, args));
    }

    fn parse(a: Allocator, json: []const u8) !Value {
        return std.json.parseFromSliceLeaky(Value, a, json, .{ .parse_numbers = false, .allocate = .alloc_always });
    }

    fn complain(g: *Grpc, e: anyerror) void {
        std.debug.print("raisin: grpc: {s}\n", .{g.s.reason(e)});
    }

    // ---- the other threads: what comes

    fn tell(g: *Grpc, x: Said) void {
        g.mutex.lockUncancelable(files.io);
        g.said.append(gpa, x) catch @panic("no memory");
        const first = !g.noted;
        g.noted = true;
        g.mutex.unlock(files.io);
        if (first) g.s.look();
    }

    fn requestEvent(h: *h2.Handler, s: *h2.Stream, e: h2.Event) void {
        const g: *Grpc = @alignCast(@fieldParentPtr("handler", h));
        switch (e) {
            .taken => unreachable, // (of calls)
            .closed => if (std.mem.startsWith(u8, s.path.items, HEALTH)) g.health.left(s) else if (s.owner != null) g.passer.?.left(s) else if (s.ended == null) g.tell(.{ .left = s.keep() }),
            .message => |data| g.came(s, data) catch |why| s.end(null, .{ .code = .INTERNAL, .message = files.why(why) }) catch {},
        }
    }

    pub fn came(g: *Grpc, s: *h2.Stream, data: []const u8) !void {
        const path = s.path.items;
        if (std.mem.startsWith(u8, path, HEALTH)) return g.health.answer(s, path[HEALTH.len..], data);
        // (what it is, only the others know)
        if (g.passer) |p| if (p.k.isGuest()) return p.pass(s, data, true);
        g.lockNames();
        const found = g.served.get(path);
        g.naming.unlock(files.io);
        var arena: std.heap.ArenaAllocator = .init(gpa);
        const m = found orelse {
            defer arena.deinit();
            // (it may not have started yet)
            if (g.passer) |p| if (!p.k.takes()) return p.pass(s, data, true);
            return s.end(null, try notServed(arena.allocator(), path));
        };
        if (s.timeout == 0) {
            defer arena.deinit();
            return s.end(null, .{ .code = .DEADLINE_EXCEEDED, .message = "no time was left for it" });
        }
        const fields = proto.fields(arena.allocator(), m.input, data) catch |e| {
            defer arena.deinit();
            return s.end(null, .{ .code = .INVALID_ARGUMENT, .message = switch (e) {
                error.Encoding => "proto: a string field contains invalid UTF-8",
                else => "proto: cannot parse invalid wire-format data",
            } });
        };
        if (g.passer) |p| if (!p.k.takes()) {
            arena.deinit();
            return p.pass(s, data, m.streaming);
        };
        const r = try gpa.create(Request);
        r.* = .{ .began = files.now(), .data = if (g.passer != null) try arena.allocator().dupe(u8, data) else "", .stream = s.keep(), .arena = arena, .method = m, .fields = fields, .until = if (m.streaming) std.math.maxInt(i64) else h2.clock() + @as(i64, @intCast(@min(s.timeout orelse g.timeout, 1 << 40))) };
        if (!m.streaming) _ = g.busy.fetchAdd(1, .acq_rel);
        g.tell(.{ .came = r });
    }

    fn notServed(a: Allocator, path: []const u8) !Status {
        const last = path[(if (std.mem.lastIndexOfScalar(u8, path, '/')) |i| i + 1 else 0)..];
        return .{ .code = .UNIMPLEMENTED, .message = try std.fmt.allocPrint(a, "{s}: the program serves no such method (it would define {s}_response)", .{ path, last }) };
    }

    fn lockNames(g: *Grpc) void {
        g.naming.lockUncancelable(files.io);
    }

    // ---- the program's thread

    /// Sees to what the others have told: requests are given the program, up to TOGETHER
    /// in one call.
    pub fn work(g: *Grpc) void {
        g.mutex.lockUncancelable(files.io);
        var said = g.said;
        g.said = .empty;
        g.noted = false;
        g.mutex.unlock(files.io);
        defer said.deinit(gpa);
        var some: std.ArrayList(*Request) = .empty;
        defer some.deinit(gpa);
        for (said.items) |x| {
            if (x == .came) {
                some.append(gpa, x.came) catch @panic("no memory");
                if (some.items.len >= g.most()) g.give(&some);
                continue;
            }
            g.give(&some);
            switch (x) {
                .came => unreachable,
                .left => |s| {
                    if (g.of.get(s)) |r| {
                        r.left = true;
                        g.drop(r);
                    }
                    s.drop();
                },
                .told => |t| {
                    var arena = t.arena;
                    defer arena.deinit();
                    if (g.open.contains(t.call)) g.replied(arena.allocator(), t.call, t.fields, null);
                },
                .over => |t| {
                    var arena = t.arena;
                    defer arena.deinit();
                    if (g.open.contains(t.call)) g.ended(arena.allocator(), t.call, t.status);
                    g.release(t.call);
                },
                .again => |x_| if (g.open.contains(x_)) g.send(x_) else g.release(x_),
                .unwanted => |x_| if (x_.stream) |s| s.cancel(),
                .stopping => {
                    var all: std.ArrayList(*Request) = .empty;
                    defer all.deinit(gpa);
                    var it = g.of.valueIterator();
                    while (it.next()) |r| if (r.*.method.streaming) all.append(gpa, r.*) catch {};
                    for (all.items) |r| g.finish(r, null, .{ .code = .UNAVAILABLE, .message = "the server is stopping" });
                },
            }
        }
        g.give(&some);
    }

    fn most(g: *const Grpc) usize {
        return if (g.each <= 0) TOGETHER else @intCast(std.math.clamp(@divFloor(LONGEST, g.each), 1, TOGETHER));
    }

    // Those wait no more: they are given the program.
    fn give(g: *Grpc, some: *std.ArrayList(*Request)) void {
        if (some.items.len == 0) return;
        const began = files.now();
        const n = some.items.len;
        defer {
            g.each = @divFloor(3 * g.each + @divFloor(@as(i96, files.now() - began), @as(i96, @intCast(n))), 4);
            some.clearRetainingCapacity();
        }
        var plain: std.ArrayList(*Request) = .empty;
        defer plain.deinit(gpa);
        const full = g.s.full();
        for (some.items) |r| {
            if (g.passer) |p| if (!g.s.leading) {
                // (it did when that came)
                p.pass(r.stream, r.data, r.method.streaming) catch {};
                g.forget(r);
                continue;
            };
            g.of.put(gpa, r.stream, r) catch @panic("no memory");
            std.debug.print("raisin: DBG gives {s} epoch={any} own={d}\n", .{ if (r.data.len > 12) r.data[4..12] else "", r.stream.epoch, g.s.epoch }); // DBG
            if (g.s.isStale(r.stream.epoch)) {
                g.finish(r, null, .{ .code = .UNAVAILABLE, .message = divide.STALE });
            } else if (g.served.get(r.method.path) == null) { // (a rollback)
                g.finish(r, null, notServed(r.arena.allocator(), r.method.path) catch .{ .code = .UNIMPLEMENTED });
            } else if (full) {
                g.finish(r, null, .{ .code = .RESOURCE_EXHAUSTED, .message = "the disk is nearly full" });
            } else if (g.isPlain(r)) {
                plain.append(gpa, r) catch @panic("no memory");
            } else {
                g.givePlain(plain.items);
                plain.clearRetainingCapacity();
                g.alone(r);
            }
        }
        g.givePlain(plain.items);
    }

    // Can the fields be given as text (serve/grpc.ray's now, many)?
    fn isPlain(g: *const Grpc, r: *Request) bool {
        if (!g.quick.contains(r.method.name)) return false;
        for (r.fields) |f| if (eql(u8, f[0], "id") or std.mem.indexOfScalar(u8, f[1], '\n') != null) return false;
        return true;
    }

    fn plainText(r: *Request) ![]const u8 {
        var out: std.ArrayList(u8) = .empty;
        for (r.fields, 0..) |f, i| try out.print(r.arena.allocator(), "{s}{s} = {s}", .{ if (i > 0) ", " else "", f[0], f[1] });
        return out.items;
    }

    fn wrong(g: *Grpc, e: anyerror) Status {
        return .{ .code = if (g.s.mends) .UNAVAILABLE else .INTERNAL, .message = g.s.reason(e) };
    }

    fn givePlain(g: *Grpc, rs: []*Request) void {
        if (rs.len == 0) return;
        if (rs.len == 1) return g.alone(rs[0]);
        g.together(rs) catch |e| {
            const why = g.wrong(e);
            for (rs) |r| g.finish(r, null, why);
        };
    }

    fn together(g: *Grpc, rs: []*Request) !void {
        var arena: std.heap.ArenaAllocator = .init(gpa);
        defer arena.deinit();
        const a = arena.allocator();
        const texts = try a.alloc(proto.Pair, rs.len);
        for (texts, rs) |*t, r| t.* = .{ r.method.name, try plainText(r) };
        const both = try g.ask(a, "many", .{texts});
        const ids = list(at(both, 0));
        if (ids.len != rs.len) return error.InvalidArgument;
        for (rs, ids) |r, id| g.wait(r, id) catch @panic("no memory");
        g.deliver(a, at(both, 1));
    }

    // For one that is given in a call of its own, which may answer it before it ends (early).
    fn alone(g: *Grpc, r: *Request) void {
        g.current = r;
        defer g.current = null;
        var arena: std.heap.ArenaAllocator = .init(gpa);
        defer arena.deinit();
        const a = arena.allocator();
        const both = (if (g.isPlain(r)) blk: {
            const t = plainText(r) catch |e| break :blk e;
            break :blk if (g.s.tell("grpc.now", r.method.name, t)) |x| parse(a, x) else |e| e;
        } else g.ask(a, "request", .{ r.method.name, r.fields })) catch |e| {
            if (g.current == null) return g.complain(e); // (answered: what else it did may be lost)
            return g.finish(r, null, g.wrong(e));
        };
        if (g.current != null) g.wait(r, at(both, 0)) catch @panic("no memory");
        g.deliver(a, at(both, 1));
    }

    /// The request being given the program has its answer, before the call ends
    /// (serve/host.ray's answer_early). did: as deliver's, JSON.
    pub fn early(g: *Grpc, did: []const u8) !void {
        var arena: std.heap.ArenaAllocator = .init(gpa);
        defer arena.deinit();
        const a = arena.allocator();
        for (list((try parse(a, did)).object.get("ready"))) |t| {
            const r = g.current orelse continue;
            if (!eql(u8, r.method.name, text(at(t, 0))) or r.method.streaming) continue;
            g.current = null;
            g.answer(a, r, at(t, 2), at(t, 3));
        }
    }

    // It waits for its answer: id is its key, or (code, message), as it is refused.
    fn wait(g: *Grpc, r: *Request, id: Value) !void {
        if (id == .array) return g.finish(r, null, status(id));
        const a = r.arena.allocator();
        r.id = try copy(a, id);
        r.key = try waitKey(a, r.method.name, id);
        const e = try g.waiting.getOrPut(gpa, r.key);
        if (!e.found_existing) {
            e.key_ptr.* = try gpa.dupe(u8, r.key);
            e.value_ptr.* = .empty;
        }
        try e.value_ptr.append(gpa, r);
        if (r.method.streaming) r.stream.open(); // (so that the client knows that it was taken)
    }

    fn waitKey(a: Allocator, name: []const u8, id: Value) ![]const u8 {
        return std.fmt.allocPrint(a, "{s}\x00{f}", .{ name, std.json.fmt(id, .{}) });
    }

    fn unwait(g: *Grpc, r: *Request) bool {
        const e = g.waiting.getEntry(r.key) orelse return false;
        for (e.value_ptr.items, 0..) |x, i| if (x == r) {
            _ = e.value_ptr.orderedRemove(i);
            break;
        };
        if (e.value_ptr.items.len > 0) return false;
        e.value_ptr.deinit(gpa);
        const key = e.key_ptr.*;
        _ = g.waiting.remove(r.key);
        gpa.free(key);
        return true;
    }

    // It is answered: a message, or how it failed.
    fn finish(g: *Grpc, r: *Request, data: ?[]const u8, how: Status) void {
        // (another copy counts how long its clients wait)
        if (g.s.ledger) |l| if (!r.method.streaming and (g.passer == null or r.stream.conn.handler != &g.passer.?.inner)) l.waited(1, files.now() - r.began);
        if (!r.left) r.stream.end(data, how) catch {};
        if (r.key.len > 0) _ = g.unwait(r);
        g.forget(r);
    }

    // Nobody waits for it any more.
    fn drop(g: *Grpc, r: *Request) void {
        if (r.key.len > 0 and g.unwait(r)) {
            _ = g.s.call("grpc.forget", .{ r.method.name, r.id }) catch |e| g.complain(e);
        }
        g.forget(r);
    }

    fn forget(g: *Grpc, r: *Request) void {
        _ = g.of.remove(r.stream);
        if (!r.method.streaming) _ = g.busy.fetchSub(1, .acq_rel);
        r.stream.drop();
        var arena = r.arena;
        gpa.destroy(r);
        arena.deinit();
    }

    fn answer(g: *Grpc, a: Allocator, r: *Request, value: Value, failure: Value) void {
        if (failure == .array) return g.finish(r, null, status(failure));
        var why: []const u8 = "";
        const data = proto.encode(a, r.method.output, value, &why) catch |e| return g.finish(r, null, .{ .code = .INTERNAL, .message = if (e == error.Failed) why else "no memory" });
        g.finish(r, data, .{});
    }

    /// After an update that isn't a request's: answers those that it answers, and makes its calls.
    pub fn after(g: *Grpc) void {
        var arena: std.heap.ArenaAllocator = .init(gpa);
        defer arena.deinit();
        const a = arena.allocator();
        g.deliver(a, g.ask(a, "after", .{}) catch |e| return g.complain(e));
    }

    // did: what serve/grpc.ray's after gives.
    fn deliver(g: *Grpc, a: Allocator, did: Value) void {
        if (did != .object) return;
        for (list(did.object.get("ready"))) |t| {
            const name = text(at(t, 0)); // (method, id, value, error)
            const key = waitKey(a, name, at(t, 1)) catch @panic("no memory");
            const all = g.waiting.get(key) orelse continue;
            const rs = a.dupe(*Request, all.items) catch @panic("no memory");
            for (rs) |r| {
                if (!r.method.streaming) {
                    g.answer(a, r, at(t, 2), at(t, 3));
                    continue;
                }
                if (at(t, 3) == .array) {
                    g.finish(r, null, status(at(t, 3)));
                    continue;
                }
                var why: []const u8 = "";
                const data = proto.encode(a, r.method.output, at(t, 2), &why) catch {
                    g.finish(r, null, .{ .code = .INTERNAL, .message = why });
                    continue;
                };
                if (r.stream.send(data) catch false) continue;
                r.stream.end(null, .{ .code = .RESOURCE_EXHAUSTED, .message = std.fmt.allocPrint(a, "{s}: more than {d} messages behind", .{ name, h2.BEHIND }) catch "" }) catch {};
                g.drop(r);
            }
        }
        for (list(did.object.get("calls"))) |t| g.call(text(at(t, 0)), at(t, 1), at(t, 2)) catch |e| g.complain(e); // (method, id, value)
    }

    /// What has waited too long fails.
    pub fn look(g: *Grpc) void {
        const now = h2.clock();
        if (now - g.looked < 20) return;
        g.looked = now;
        var late: std.ArrayList(*Request) = .empty;
        defer late.deinit(gpa);
        var it = g.of.valueIterator();
        while (it.next()) |r| if (r.*.until <= now) late.append(gpa, r.*) catch {};
        for (late.items) |r| {
            const why = std.fmt.allocPrint(r.arena.allocator(), "{s}_response: no answer to request {f}", .{ r.method.name, std.json.fmt(r.id, .{}) }) catch "";
            r.stream.end(null, .{ .code = .DEADLINE_EXCEEDED, .message = why }) catch {};
            g.drop(r);
        }
        var i: usize = 0;
        while (i < g.open.count()) {
            const x = g.open.keys()[i];
            if (x.until != null and x.until.? <= now) {
                g.ended(x.arena.allocator(), x, .{ .code = .DEADLINE_EXCEEDED, .message = "context deadline exceeded" });
                i = 0;
            } else i += 1;
        }
    }

    // ---- calls

    fn call(g: *Grpc, name: []const u8, id: Value, value: Value) !void {
        const m = g.named.get(name) orelse return;
        const x = try gpa.create(Call);
        x.* = .{ .g = g, .arena = .init(gpa), .made = undefined, .method = m, .until = if (m.streaming) null else h2.clock() + @as(i64, @intCast(g.timeout)) };
        const a = x.arena.allocator();
        x.made = .{ .name = try a.dupe(u8, name), .id = try copy(a, id), .value = try copy(a, value) };
        if (g.calls) |*log| log.called(a, x.made);
        try g.open.put(gpa, x, {});
        if (!m.streaming) _ = g.busy.fetchAdd(1, .acq_rel);
        var why: []const u8 = "";
        const failure: Status = if (g.uncalled) .{ .code = .UNAVAILABLE, .message = "it wasn't called: the program plays on a copy of a journal (--calls has it make calls)" } else blk: {
            x.data = proto.encode(a, m.input, x.made.value, &why) catch break :blk .{ .code = .INVALID_ARGUMENT, .message = why };
            x.target = g.targetOf(m.service) orelse break :blk .{ .code = .UNAVAILABLE, .message = "there is no address to call it at" };
            return g.send(x);
        };
        // (told as if it had been called: after the update that asked for it)
        g.tell(.{ .over = .{ .call = x, .status = failure, .arena = .init(gpa) } });
    }

    fn targetOf(g: *Grpc, service: []const u8) ?*h2.Target {
        for ([_][]const u8{ service, "" }) |s| for (g.targets) |*t| if (eql(u8, t.service, s)) return &t.to;
        return null;
    }

    fn send(g: *Grpc, x: *Call) void {
        const now = h2.clock();
        x.target.call(.{ .path = x.method.path, .data = x.data, .timeout = if (x.until) |u| @intCast(@max(u - now, 1)) else null, .owner = x, .made = made }) catch |e|
            g.tell(.{ .over = .{ .call = x, .status = .{ .code = .UNAVAILABLE, .message = files.why(e) }, .arena = .init(gpa) } });
    }

    // (by the program's thread, or one that connects)
    fn made(owner: *anyopaque, stream: error{Unavailable}!*h2.Stream, why: []const u8) void {
        const x: *Call = @ptrCast(@alignCast(owner));
        const g = x.g;
        const s = stream catch {
            var arena: std.heap.ArenaAllocator = .init(gpa);
            const said = arena.allocator().dupe(u8, why) catch "";
            return g.tell(.{ .over = .{ .call = x, .status = .{ .code = .UNAVAILABLE, .message = said }, .arena = arena } });
        };
        g.mutex.lockUncancelable(files.io);
        if (x.stream) |had| had.drop();
        x.stream = s;
        const over = x.over;
        g.mutex.unlock(files.io);
        if (over) g.tell(.{ .unwanted = x });
    }

    // (by the connection's thread: the call is there until it has told that it is over)
    fn callEvent(_: *h2.Handler, s: *h2.Stream, e: h2.Event) void {
        const x: *Call = @ptrCast(@alignCast(s.owner.?));
        const g = x.g;
        var arena: std.heap.ArenaAllocator = .init(gpa);
        const a = arena.allocator();
        switch (e) {
            .message => |data| {
                const m = x.method;
                const fields = proto.fields(if (m.streaming) a else x.arena.allocator(), m.output, data) catch {
                    arena.deinit();
                    return; // (its end says so)
                };
                if (m.streaming) return g.tell(.{ .told = .{ .call = x, .fields = fields, .arena = arena } });
                arena.deinit();
                x.reply = fields;
            },
            .taken => arena.deinit(),
            .closed => |c| {
                if (c.retry and !x.again) {
                    x.again = true;
                    arena.deinit();
                    return g.tell(.{ .again = x });
                }
                const said = a.dupe(u8, c.status.message) catch "";
                const how: Status = if (c.status.code == .OK and !x.method.streaming and x.reply == null) .{ .code = .INTERNAL, .message = "the answer has no message that can be read" } else .{ .code = c.status.code, .message = said };
                g.tell(.{ .over = .{ .call = x, .status = how, .arena = arena } });
            },
        }
    }

    // The call is over: the program is told.
    fn ended(g: *Grpc, a: Allocator, x: *Call, how: Status) void {
        _ = g.open.swapRemove(x);
        if (how.code == .OK and x.method.streaming) {
            g.isOver(a, x.made.key(a) catch return, false);
        } else g.replied(a, x, if (how.code == .OK) x.reply.? else &.{}, if (how.code == .OK) null else how);
        g.leave(x);
    }

    // It isn't waited for any more.
    fn leave(g: *Grpc, x: *Call) void {
        _ = g.open.swapRemove(x);
        if (!x.method.streaming) _ = g.busy.fetchSub(1, .acq_rel);
        g.mutex.lockUncancelable(files.io);
        const s = if (x.stream) |s| s.keep() else null;
        x.over = true;
        g.mutex.unlock(files.io);
        if (s) |stream| {
            stream.cancel(); // (if it isn't closed)
            stream.drop();
        }
    }

    // Its connection has nothing more to say of it.
    fn release(g: *Grpc, x: *Call) void {
        _ = g.open.swapRemove(x);
        if (x.stream) |s| s.drop();
        var arena = x.arena;
        gpa.destroy(x);
        arena.deinit();
    }

    fn replied(g: *Grpc, a: Allocator, x: *Call, fields: []const proto.Pair, failure: ?Status) void {
        g.reply(a, x.made, fields, failure, failure != null or !x.method.streaming) catch |e| g.complain(e);
        g.after();
    }

    // Gives the program the reply, a message of its stream, or the failure. over: is that the end of it?
    fn reply(g: *Grpc, a: Allocator, c: Made, fields: []const proto.Pair, failure: ?Status, over: bool) !void {
        if (over and g.calls != null) {
            const input = try std.fmt.allocPrint(a, "{s}{s}", .{ c.name, if (failure != null) "_failure" else "_reply" });
            g.isOver(a, try c.key(a), g.tells.contains(input));
        }
        const why: ?[2][]const u8 = if (failure) |f| .{ @tagName(f.code), f.message } else null;
        _ = try g.s.call("grpc.reply", .{ c.name, c.id, fields, why, c.value });
    }

    // ---- stopping (by a thread of its own)

    /// No request is taken any more; those taken are answered (which may take calls), and
    /// then the streams end. Until the time given (h2.clock's).
    pub fn drain(g: *Grpc, until: i64) void {
        g.health.shutdown();
        if (g.server) |*x| x.close();
        if (g.passer) |p| p.inside.close();
        g.idle(until);
        if (g.passer) |p| p.stop(until);
        g.tell(.stopping);
        g.health.end();
        const last = @max(until, h2.clock() + 1000);
        if (g.server) |*x| while (x.open() > 0 and h2.clock() < last) pause(5);
        if (g.passer != null) @import("pass.zig").Passer.sent(last);
    }

    /// Takes no more requests until server.bell.end, and waits as idle.
    pub fn hold(g: *Grpc, until: i64) void {
        if (g.server) |*x| {
            x.bell.ring();
            x.goAway();
        }
        g.idle(until);
    }

    /// Waits until every request has its answer, and every call its reply.
    pub fn idle(g: *Grpc, until: i64) void {
        while (g.busy.load(.acquire) > 0 and h2.clock() < until) pause(5);
    }
};

fn pause(ms: u32) void {
    std.Io.sleep(files.io, .fromMilliseconds(ms), .awake) catch {};
}

fn list(v: ?Value) []const Value {
    const x = v orelse return &.{};
    return if (x == .array) x.array.items else &.{};
}

fn at(v: Value, i: usize) Value {
    const l = list(v);
    return if (i < l.len) l[i] else .null;
}

fn text(v: Value) []const u8 {
    return if (v == .string) v.string else "";
}

fn status(v: Value) Status { // (code, message)
    return .{ .code = .of(text(at(v, 0))), .message = text(at(v, 1)) };
}

fn copy(a: Allocator, v: Value) !Value {
    return switch (v) {
        .string => |s| .{ .string = try a.dupe(u8, s) },
        .number_string => |s| .{ .number_string = try a.dupe(u8, s) },
        .array => |l| blk: {
            var out = std.json.Array.init(a);
            try out.ensureTotalCapacity(l.items.len);
            for (l.items) |x| out.appendAssumeCapacity(try copy(a, x));
            break :blk .{ .array = out };
        },
        .object => |o| blk: {
            var out: std.json.ObjectMap = .empty;
            for (o.keys(), o.values()) |k, x| try out.put(a, try a.dupe(u8, k), try copy(a, x));
            break :blk .{ .object = out };
        },
        else => v,
    };
}

// ---- health checks, for load balancers (the standard service grpc.health.v1.Health)

pub const Health = struct {
    mutex: std.Io.Mutex = .init,
    services: std.StringArrayHashMapUnmanaged(bool) = .empty, // those there were: is it served?
    watches: std.ArrayList(struct { stream: *h2.Stream, service: []const u8, told: u8 }) = .empty,
    down: bool = false,
    others: bool = false, // may there be services that this server doesn't know of?
    /// Of several copies of a server: does this one lead, and does any?
    among: ?struct { leads: bool, led: bool } = null,

    pub fn tells(h: *Health, leads: bool, led: bool) void {
        h.lock();
        defer h.mutex.unlock(files.io);
        if (h.among) |x| if (x.leads == leads and x.led == led) return;
        h.among = .{ .leads = leads, .led = led };
        h.tell();
    }

    fn lock(h: *Health) void {
        h.mutex.lockUncancelable(files.io);
    }

    // "" (the server) and these are served. all: there are no others.
    pub fn knows(h: *Health, now: []const []const u8, all: bool) void {
        h.lock();
        defer h.mutex.unlock(files.io);
        h.others = !all;
        for (h.services.values()) |*v| v.* = false;
        for (now) |s| h.set(s) catch {};
        h.set("") catch {};
        h.tell();
    }

    fn set(h: *Health, s: []const u8) !void {
        const e = try h.services.getOrPut(gpa, s);
        if (!e.found_existing) e.key_ptr.* = try gpa.dupe(u8, s);
        e.value_ptr.* = true;
    }

    /// Nothing is served, from now on.
    pub fn shutdown(h: *Health) void {
        h.lock();
        defer h.mutex.unlock(files.io);
        h.down = true;
        h.tell();
    }

    fn of(h: *Health, service: []const u8) u8 { // SERVING, NOT_SERVING or SERVICE_UNKNOWN
        if (h.among) |x| {
            if (eql(u8, service, "raisin.leader")) return if (x.leads and !h.down) 1 else 2;
            if (!x.led and (h.others or h.services.contains(service))) return 2;
            if (h.others and !h.down) return 1;
        }
        const s = h.services.get(service) orelse return 3;
        return if (s and !h.down) 1 else 2;
    }

    fn tell(h: *Health) void {
        for (h.watches.items) |*w| {
            const is = h.of(w.service);
            if (is == w.told) continue;
            w.told = is;
            _ = w.stream.send(&.{ 8, is }) catch {};
        }
    }

    pub fn answer(h: *Health, s: *h2.Stream, name: []const u8, data: []const u8) !void {
        // (HealthCheckRequest: service = 1)
        const service = if (data.len == 0) "" else if (data.len >= 2 and data[0] == 10 and data[1] == data.len - 2 and data[1] < 128) data[2..] else return s.end(null, .{ .code = .INVALID_ARGUMENT, .message = "not a health check" });
        const check = eql(u8, name, "Check");
        if (!check and !eql(u8, name, "Watch")) return s.end(null, .{ .code = .UNIMPLEMENTED, .message = "Health has no such method" });
        h.lock();
        defer h.mutex.unlock(files.io);
        const is = h.of(service);
        if (check) return if (is == 3) s.end(null, .{ .code = .NOT_FOUND, .message = "unknown service" }) else s.end(&.{ 8, is }, .{});
        try h.watches.append(gpa, .{ .stream = s.keep(), .service = try gpa.dupe(u8, service), .told = is });
        _ = try s.send(&.{ 8, is });
    }

    pub fn left(h: *Health, s: *h2.Stream) void {
        h.lock();
        defer h.mutex.unlock(files.io);
        for (h.watches.items, 0..) |w, i| if (w.stream == s) {
            gpa.free(w.service);
            _ = h.watches.swapRemove(i);
            return s.drop();
        };
    }

    // The server ends.
    pub fn end(h: *Health) void {
        h.lock();
        defer h.mutex.unlock(files.io);
        for (h.watches.items) |w| w.stream.end(null, .{ .code = .CANCELED, .message = "Stream has ended." }) catch {};
    }
};
