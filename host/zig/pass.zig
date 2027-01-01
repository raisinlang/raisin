//! gRPC requests that come to a copy of a server that doesn't lead (cluster.zig): the one
//! that leads answers them, over HTTP/2 again (h2.zig), inside a link of the copies'. While
//! none leads, a request waits a little. One that may have been taken isn't sent twice:
//! its client is told UNAVAILABLE.
const std = @import("std");
const files = @import("files.zig");
const h2 = @import("h2.zig");
const links = @import("link.zig");
const copies = @import("copies.zig");
const Cluster = @import("cluster.zig").Cluster;
const Grpc = @import("grpc.zig").Grpc;
const c = std.c;

const gpa = std.heap.c_allocator;
const eql = std.mem.eql;
const clock = copies.clock;

const HOLDING = 2000; // ms
const NOT_TAKEN = "raisin: this copy doesn't lead, and did nothing";

/// A copy that may lead.
const Far = struct { target: h2.Target, p: *Passer };

const Passing = struct {
    p: *Passer,
    s: *h2.Stream, // held: the client's
    data: []const u8,
    streaming: bool,
    began: i64, // when it came, in ns
    ends: i64, // when the client's time is over
    until: i64, // ... it isn't tried any more
    // with p.mutex:
    trying: bool = true, // does somebody have it, or wait for the one that leads?
    left: bool = false, // the client did
    far: ?*h2.Stream = null, // held
    // of the far connection's thread:
    reply: ?[]const u8 = null, // to be sent with the end
    said: bool = false,
};

pub const Passer = struct {
    k: *Cluster,
    g: *Grpc,
    /// Requests that other copies passed on.
    inside: h2.Server = undefined,
    inner: h2.Handler = .{ .event = innerEvent },
    far: h2.Handler = .{ .event = farEvent },
    mutex: std.Io.Mutex = .init,
    more: std.Io.Condition = .init,
    fars: std.StringHashMapUnmanaged(*Far) = .empty,
    held: std.ArrayList(*Passing) = .empty, // to be tried (again)
    all: std.AutoArrayHashMapUnmanaged(*Passing, void) = .empty,

    pub fn start(k: *Cluster, g: *Grpc) !*Passer {
        const p = try gpa.create(Passer);
        p.* = .{ .k = k, .g = g };
        p.inside = .{ .fd = -1, .handler = &p.inner };
        (try std.Thread.spawn(.{ .stack_size = 1 << 20 }, retry, .{p})).detach();
        k.passer = p;
        return p;
    }

    fn lock(p: *Passer) void {
        p.mutex.lockUncancelable(files.io);
    }

    fn unlock(p: *Passer) void {
        p.mutex.unlock(files.io);
    }

    // ---- those of this copy's clients

    /// Has the request answered (this copy didn't lead when it came).
    pub fn pass(p: *Passer, s: *h2.Stream, data: []const u8, streaming: bool) !void {
        // (a copy that asks tries again itself)
        if (s.conn.handler == &p.inner) return s.end(null, .{ .code = .UNAVAILABLE, .message = NOT_TAKEN });
        const x = try gpa.create(Passing);
        const now = clock();
        x.* = .{ .p = p, .s = s.keep(), .data = try gpa.dupe(u8, data), .streaming = streaming, .began = files.now(), .ends = now + @as(i64, @intCast(@min(s.timeout orelse if (streaming) 1 << 40 else p.g.timeout, 1 << 40))), .until = now + HOLDING };
        {
            p.lock();
            defer p.unlock();
            try p.all.put(gpa, x, {});
        }
        s.owner = x;
        p.attempt(x);
    }

    // (by whoever has it)
    fn attempt(p: *Passer, x: *Passing) void {
        const now = clock();
        p.lock();
        const left_ = x.left;
        p.unlock();
        if (left_) return p.over(x);
        if (p.k.takes()) {
            x.s.owner = null;
            p.g.came(x.s, x.data) catch |e| x.s.end(null, .{ .code = .INTERNAL, .message = files.why(e) }) catch {};
            return p.forget(x);
        }
        const to = p.k.leader();
        if (now > @min(x.until, x.ends)) return p.finish(x, null, .{ .code = .UNAVAILABLE, .message = "no copy of the server leads" });
        // (one that still follows the group that it is to have half of waits until it is a copy of its own: who leads that one
        // leads the other half, which would take the request though it isn't its group's any more, and it would be lost)
        if (to.len == 0 or eql(u8, to, p.k.address) or p.k.shadows()) return p.hold(x);
        const f = p.farOf(to) catch return p.hold(x);
        f.target.call(.{ .path = x.s.path.items, .data = x.data, .timeout = if (x.streaming and x.s.timeout == null) null else @intCast(@max(x.ends - now, 1)), .epoch = x.s.epoch, .owner = x, .made = made }) catch p.hold(x);
    }

    fn farOf(p: *Passer, address: []const u8) !*Far {
        p.lock();
        defer p.unlock();
        if (p.fars.get(address)) |f| return f;
        const f = try gpa.create(Far);
        const own = try gpa.dupe(u8, address);
        f.* = .{ .p = p, .target = .{ .address = own, .handler = &p.far, .dials = dials } };
        try p.fars.put(gpa, own, f);
        return f;
    }

    // (with locks of the connection's)
    fn made(owner: *anyopaque, stream: error{Unavailable}!*h2.Stream, _: []const u8) void {
        const x: *Passing = @ptrCast(@alignCast(owner));
        const s = stream catch return x.p.hold(x);
        x.p.lock();
        defer x.p.unlock();
        if (x.far) |had| had.drop();
        x.far = s;
    }

    fn farEvent(_: *h2.Handler, s: *h2.Stream, e: h2.Event) void {
        const x: *Passing = @ptrCast(@alignCast(s.owner.?));
        const p = x.p;
        switch (e) {
            .message => |data| {
                x.said = true;
                if (x.streaming) {
                    if (!(x.s.send(data) catch false)) x.s.end(null, .{ .code = .RESOURCE_EXHAUSTED, .message = "too many messages behind" }) catch {};
                } else if (x.reply == null) x.reply = gpa.dupe(u8, data) catch null;
            },
            .taken => if (x.streaming) x.s.open(),
            .closed => |how| {
                if (!x.said and (how.retry or eql(u8, how.status.message, NOT_TAKEN))) return p.hold(x);
                p.finish(x, x.reply, how.status);
            },
        }
    }

    fn finish(p: *Passer, x: *Passing, data: ?[]const u8, how: h2.Status) void {
        if (p.g.s.ledger) |l| if (!x.streaming) l.waited(1, files.now() - x.began);
        x.s.end(data, how) catch {};
        p.over(x);
    }

    // Nobody has it any more; its client may still be there.
    fn over(p: *Passer, x: *Passing) void {
        p.lock();
        x.trying = false;
        const gone = x.left;
        p.unlock();
        if (gone) p.forget(x);
    }

    fn hold(p: *Passer, x: *Passing) void {
        p.lock();
        defer p.unlock();
        p.held.append(gpa, x) catch @panic("no memory");
        p.more.signal(files.io);
    }

    fn retry(p: *Passer) void {
        while (true) {
            p.lock();
            while (p.held.items.len == 0) p.more.waitUncancelable(files.io, &p.mutex);
            p.unlock();
            copies.pause(5);
            p.lock();
            var some = p.held;
            p.held = .empty;
            p.unlock();
            defer some.deinit(gpa);
            for (some.items) |x| p.attempt(x);
        }
    }

    /// The client has its answer, or left.
    pub fn left(p: *Passer, s: *h2.Stream) void {
        const x: *Passing = @ptrCast(@alignCast(s.owner.?));
        p.lock();
        x.left = true;
        const has = x.trying;
        const far = if (has) (if (x.far) |f| f.keep() else null) else null;
        p.unlock();
        if (!has) return p.forget(x);
        if (far) |f| {
            f.cancel();
            f.drop();
        }
    }

    fn forget(p: *Passer, x: *Passing) void {
        p.lock();
        _ = p.all.swapRemove(x);
        p.unlock();
        if (x.far) |f| f.drop();
        if (x.reply) |r| gpa.free(r);
        x.s.drop();
        gpa.free(x.data);
        gpa.destroy(x);
    }

    /// The server ends: those that are asked for are answered, until then, and streams end.
    pub fn stop(p: *Passer, until: i64) void {
        while (clock() < until) : (copies.pause(5)) {
            var streams: std.ArrayList(*h2.Stream) = .empty;
            defer streams.deinit(gpa);
            var others = false;
            p.lock();
            for (p.all.keys()) |x| {
                if (!x.streaming) others = others or x.trying else streams.append(gpa, x.s.keep()) catch {};
            }
            p.unlock();
            for (streams.items) |s| {
                s.end(null, .{ .code = .UNAVAILABLE, .message = "the server is stopping" }) catch {};
                s.drop();
            }
            if (!others) return;
        }
    }

    // ---- the connections between copies

    fn dials(t: *h2.Target) ?c.fd_t {
        const f: *Far = @alignCast(@fieldParentPtr("target", t));
        return reach(t.address, f.p.k.key, .grpc, copies.own_group);
    }

    /// A connection to another server for gRPC requests, or null.
    pub fn reach(address: []const u8, key: links.Key, what: copies.For, group: u16) ?c.fd_t {
        const l = gpa.create(links.Link) catch return null;
        copies.connectTo(l, address, key, what, group) catch {
            gpa.destroy(l);
            return null;
        };
        const both = pair() catch {
            _ = c.close(l.fd);
            gpa.destroy(l);
            return null;
        };
        const t2 = std.Thread.spawn(.{ .stack_size = 1 << 20 }, struct {
            fn run(x: *links.Link, fd: c.fd_t) void {
                join(x, fd);
                _ = c.close(x.fd);
                gpa.destroy(x);
            }
        }.run, .{ l, both[1] }) catch return null;
        t2.detach();
        return both[0];
    }

    /// Another copy's connection, until it ends.
    pub fn serve(p: *Passer, l: *links.Link) void {
        serveBy(&p.inside, l);
    }

    /// ... or that of a server which has no copy: its requests are answered as those of this one's clients.
    pub fn front(p: *Passer, l: *links.Link) void {
        if (p.g.server) |*x| serveBy(x, l);
    }

    pub fn serveBy(server: *h2.Server, l: *links.Link) void {
        _ = joined.fetchAdd(1, .acq_rel);
        defer _ = joined.fetchSub(1, .acq_rel);
        const both = pair() catch return;
        server.take(both[0]);
        join(l, both[1]);
    }

    // How many of those there are.
    var joined: std.atomic.Value(usize) = .init(0);

    /// This server ends (and takes no more of the others' requests): waits until what was answered is on its way to them.
    pub fn sent(until: i64) void {
        while (joined.load(.acquire) > 0 and clock() < until) copies.pause(2);
    }

    fn pair() ![2]c.fd_t {
        var both: [2]c.fd_t = undefined;
        if (c.socketpair(c.AF.UNIX, c.SOCK.STREAM, 0, &both) != 0) return error.InputOutput;
        for (both) |fd| _ = c.fcntl(fd, c.F.SETFD, @as(c_int, c.FD_CLOEXEC));
        return both;
    }

    // What comes at one goes out at the other, until either ends; fd is closed then.
    fn join(l: *links.Link, fd: c.fd_t) void {
        defer _ = c.close(fd);
        copies.within(l.fd, 0);
        const t = std.Thread.spawn(.{ .stack_size = 1 << 20 }, out, .{ l, fd }) catch return;
        defer t.join();
        const buf = gpa.alloc(u8, 1 << 16) catch return;
        defer gpa.free(buf);
        while (l.read(buf)) |n| {
            if (copies.isCut()) break;
            if (c.send(fd, buf.ptr, n, c.MSG.NOSIGNAL) != n) break;
        } else |_| {}
        for ([_]c.fd_t{ fd, l.fd }) |x| _ = c.shutdown(x, c.SHUT.RDWR);
    }

    fn out(l: *links.Link, fd: c.fd_t) void {
        const buf = gpa.alloc(u8, 1 << 16) catch return;
        defer gpa.free(buf);
        while (true) {
            const n = c.recv(fd, buf.ptr, buf.len, 0);
            if (n < 0 and c.errno(n) == .INTR) continue;
            if (n <= 0 or copies.isCut()) break;
            l.write(buf[0..@intCast(n)]) catch break;
        }
        for ([_]c.fd_t{ fd, l.fd }) |x| _ = c.shutdown(x, c.SHUT.RDWR);
    }

    fn innerEvent(h: *h2.Handler, s: *h2.Stream, e: h2.Event) void {
        const p: *Passer = @alignCast(@fieldParentPtr("inner", h));
        p.g.handler.event(&p.g.handler, s, e);
    }
};
