//! Runs a program apart from all that it does: nothing it prints or writes gets
//! anywhere, but what that was is told. For its state (journal.zig), and for
//! raisin's own programs (system/apart.ray's question).
const std = @import("std");
const files = @import("files.zig");
const host = @import("host.zig");
const engine = @import("engine.zig").own;
const disk = @import("disk.zig");
const wasm = @import("wasm.zig");
const Tools = @import("engine.zig").Tools;
const native = @import("engine.zig").native;
const about_ = @import("about.zig");

const Allocator = std.mem.Allocator;
const gpa = std.heap.c_allocator;
const eql = std.mem.eql;
const starts = std.mem.startsWith;

pub const DUMP = "\x00dump";
pub const RESTORE = "\x00restore ";
const SNAPSHOT = "snapshot "; // (what it answers to DUMP)

/// Lines that a program is given: commands, and whole lines of texts.
pub const Lines = struct {
    parts: std.ArrayList(Part) = .empty,
    next_part: usize = 0,
    part: i32 = -1, // of the last line given
    n: usize = 0, // ... which of that part's it was

    pub const Part = struct { text: []const u8, command: bool = false, quiet: bool = false, at: usize = 0, count: usize = 0, whole: []const u8 = "" };
    const Next = struct { line: []const u8, command: bool };

    pub fn command(l: *Lines, text: []const u8) !void {
        try l.parts.append(gpa, .{ .text = text, .command = true, .whole = if (eql(u8, text, DUMP)) "" else text });
    }

    /// The lines of data, which is then the Lines': each is one only if it has its end, "\n".
    pub fn data(l: *Lines, all: []const u8) !void {
        try l.parts.append(gpa, .{ .text = whole(all), .whole = all });
    }

    pub fn whole(all: []const u8) []const u8 {
        return all[0..if (std.mem.lastIndexOfScalar(u8, all, '\n')) |i| i + 1 else 0];
    }

    pub fn left(l: *Lines) bool {
        while (l.next_part < l.parts.items.len) : (l.next_part += 1) {
            const p = &l.parts.items[l.next_part];
            if (if (p.command) p.count == 0 else p.at < p.text.len) return true;
        }
        return false;
    }

    /// It is there until the Lines go.
    pub fn next(l: *Lines) ?Next {
        if (!l.left()) return null;
        const p = &l.parts.items[l.next_part];
        l.part = @intCast(l.next_part);
        l.n = p.count;
        p.count += 1;
        if (p.command) return .{ .line = p.text, .command = true };
        const from = p.at;
        const end = std.mem.indexOfScalarPos(u8, p.text, from, '\n').?;
        p.at = end + 1;
        return .{ .line = p.text[from..end], .command = false };
    }

    pub fn drop(l: *Lines) void {
        l.next_part = l.parts.items.len;
    }

    pub fn deinit(l: *Lines) void {
        for (l.parts.items) |p| gpa.free(p.whole);
        l.parts.deinit(gpa);
    }
};

/// What a program's top level read: path -> its hash, or null.
pub const Reads = std.StringArrayHashMapUnmanaged(?[]const u8);

/// What a recorded release's top level is given, when it is run again: the same files and times.
pub const Recorded = struct {
    dir: []const u8, // of the release
    reads: Reads = .empty,
    times: []const []const u8 = &.{},
    at: usize = 0,

    pub fn read(r: *const Recorded, a: Allocator, path: []const u8) ![]u8 {
        const key = (r.reads.get(path) orelse null) orelse return error.FileNotFound;
        return files.read(a, try std.fmt.allocPrint(a, "{s}/files/{s}", .{ r.dir, key }));
    }

    pub fn clock(r: *Recorded, now: []const u8) []const u8 {
        if (r.times.len == 0) return now;
        defer r.at += 1;
        return r.times[@min(r.at, r.times.len - 1)];
    }
};

// ---- for its state

/// Its output is dropped, and so are its files (it did that already).
const Dumped = struct {
    client: host.Client = .{ .vtable = &.{ .write = write, .line = line, .read = read, .save = save, .clock = clock } },
    a: Allocator,
    lines: *Lines,
    recorded: ?*Recorded,
    keys: ?[]const u8,
    dumping: bool = false,
    out: std.ArrayList(u8) = .empty,
    err: std.ArrayList(u8) = .empty,
    reads: Reads = .empty,
    no_clock: bool, // (then there is no need to go on once it asks for the time)
    clocked: bool = false,
    since: ?i64 = null,
    spent: i64 = 0, // ns, for the lines, without restoring a state and writing it

    fn of(c: *host.Client) *Dumped {
        return @fieldParentPtr("client", c);
    }
    fn write(c: *host.Client, to: host.Stream, b: []const u8) void {
        const p = of(c);
        if (!p.dumping or to == .out) return;
        (if (to == .err) p.err.appendSlice(p.a, b) else p.out.appendSlice(p.a, b)) catch @panic("no memory");
    }
    fn read(c: *host.Client, a: Allocator, path: []const u8) anyerror![]u8 {
        const p = of(c);
        const data = (if (p.recorded) |r| r.read(a, path) else files.read(a, path)) catch |e| {
            try p.reads.put(p.a, try p.a.dupe(u8, path), null);
            return e;
        };
        try p.reads.put(p.a, try p.a.dupe(u8, path), try disk.hex(p.a, data));
        return data;
    }
    fn save(_: *host.Client, _: Allocator, _: []const files.Output, _: host.Client.Writer) anyerror!?[]const u8 {
        return null;
    }
    fn clock(c: *host.Client, now: []const u8) []const u8 {
        const p = of(c);
        p.clocked = true;
        if (p.no_clock) p.lines.drop();
        return if (p.recorded) |r| r.clock(now) else now;
    }
    fn line(c: *host.Client, before: i32) anyerror!?[]const u8 {
        const p = of(c);
        if (p.keys) |k| {
            p.keys = null;
            return try keysLine(p.a, k);
        }
        if (before != 0) return null;
        const at = files.now();
        if (p.since) |t| p.spent += at - t;
        p.since = null;
        const next = p.lines.next() orelse return null;
        if (!next.command) p.since = at;
        p.dumping = !p.lines.left();
        return next.line;
    }
};

pub const State = struct { text: []const u8, reads: Reads, spent: i64 };
pub const Of = struct { args: []const []const u8, keys: ?[]const u8, recorded: ?*Recorded };

/// The state (a line, with its "\n") of the program after lines. error.Failed:
/// why; error.Clock, with no_clock: it reads the clock, so that a replay gives another one.
pub fn stateAfter(a: Allocator, m: *engine.Module, run: Of, lines: *Lines, no_clock: bool, why: *[]const u8) !State {
    try lines.command(DUMP);
    if (run.recorded) |r| r.at = 0;
    var p = Dumped{ .a = a, .lines = lines, .keys = run.keys, .recorded = run.recorded, .no_clock = no_clock };
    const status = try engine.Program.run(m, &p.client, run.args, "main", &.{});
    if (p.clocked and no_clock) return error.Clock;
    const out = p.out.items;
    if (status != 0 or !starts(u8, out, SNAPSHOT) or std.mem.indexOfScalar(u8, out, '\n') != out.len - 1) {
        const said = std.mem.trim(u8, p.err.items, " \n");
        why.* = if (said.len > 0) said[if (std.mem.lastIndexOfScalar(u8, said, '\n')) |i| i + 1 else 0..] else try std.fmt.allocPrint(a, "the program ended (exit status {d}) before its state was printed", .{status});
        return error.Failed;
    }
    return .{ .text = out[SNAPSHOT.len..], .reads = p.reads, .spent = p.spent };
}

/// The argument `%keys=K/N` isn't the program's: it is to give only the keys
/// K, K + N, K + 2N... to new members, which its first line says.
pub fn keysLine(a: Allocator, keys: []const u8) ![]u8 {
    const slash = std.mem.indexOfScalar(u8, keys, '/').?;
    return std.fmt.allocPrint(a, "\x00keys {s} {s}", .{ keys[0..slash], keys[slash + 1 ..] });
}

pub const KEYS = "%keys=";

/// args without that, which is keys then.
pub fn ownArgs(a: Allocator, args: []const []const u8, keys: *?[]const u8) ![]const []const u8 {
    var own: std.ArrayList([]const u8) = .empty;
    for (args) |x| if (starts(u8, x, KEYS)) {
        if (keys.* == null) keys.* = x[KEYS.len..];
    } else try own.append(a, x);
    return own.items;
}

// ---- when asked: system/apart.ray says what the question and the answer have

/// Where contents are.
pub const Ref = struct {
    file: ?[]const u8 = null,
    start: u64 = 0,
    end: ?u64 = null,
    given: ?[]const u8 = null,
    named: ?[]const u8 = null, // (of a program only)

    pub fn contents(r: Ref, a: Allocator, d: *disk.Disk) ![]const u8 {
        if (r.given) |key| return d.given.get(key) orelse error.NotGiven;
        const path = r.file orelse return error.NotGiven;
        return try disk.part(a, path, r.start, r.end) orelse error.FileNotFound;
    }
};

const Asked = struct {
    program: Ref,
    args: []const []const u8,
    parts: []const struct { text: []const u8 = "", then: ?Ref = null, lines: ?Ref = null, rest: ?usize = null, quiet: bool = false },
    reads: std.json.ArrayHashMap(?Ref),
    disk: bool,
    capture: bool,
    optional: []const []const u8,
    clock: []const []const u8,
    prints: bool = false,
};

const Row = struct { said: std.ArrayList(u8) = .empty, any: bool = false, err: std.ArrayList(u8) = .empty };
const Write = struct { []const u8, []const u8, []const u8 };

const Told = struct {
    client: host.Client = .{ .vtable = &.{ .write = write, .line = line, .read = read, .save = save, .clock = clock } },
    a: Allocator,
    d: *disk.Disk,
    q: *const Asked,
    lines: Lines = .{},
    keys: ?[]const u8 = null,
    rows: std.ArrayList(Row) = .empty, // of each line of a part that isn't quiet
    in_row: bool = false, // is the last one that of the last line?
    pending: std.ArrayList(u8) = .empty, // of what it tells its host: a line's beginning
    out: std.ArrayList(u8) = .empty,
    why: std.ArrayList(u8) = .empty,
    ended: bool = false,
    state: ?[]const u8 = null,
    writes: std.StringArrayHashMapUnmanaged(Write) = .empty, // by path and when
    reads: Reads = .empty,
    times: std.ArrayList([]const u8) = .empty,

    fn of(c: *host.Client) *Told {
        return @fieldParentPtr("client", c);
    }

    fn write(c: *host.Client, to: host.Stream, b: []const u8) void {
        const p = of(c);
        p.take(to, b) catch @panic("no memory");
    }

    fn take(p: *Told, to: host.Stream, b: []const u8) !void {
        const row = if (p.in_row) &p.rows.items[p.rows.items.len - 1] else null;
        switch (if (to == .out and p.q.prints) .feed else to) {
            .out => if (p.q.program.named != null) try p.out.appendSlice(p.a, b),
            .err => {
                try p.why.appendSlice(p.a, b);
                if (row) |r| try r.err.appendSlice(p.a, b);
            },
            .feed => {
                var rest = b;
                while (std.mem.indexOfScalar(u8, rest, '\n')) |i| {
                    try p.pending.appendSlice(p.a, rest[0 .. i + 1]);
                    rest = rest[i + 1 ..];
                    const l = p.pending.items;
                    if (starts(u8, l, SNAPSHOT)) {
                        p.state = try p.d.keep(l[SNAPSHOT.len..]);
                    } else if (row) |r| {
                        if (r.any) try r.said.append(p.a, '\n');
                        r.any = true;
                        try r.said.appendSlice(p.a, l[0 .. l.len - 1]);
                    }
                    p.pending.clearRetainingCapacity();
                }
                try p.pending.appendSlice(p.a, rest);
            },
        }
    }

    fn line(c: *host.Client, before: i32) anyerror!?[]const u8 {
        const p = of(c);
        if (p.keys) |k| {
            p.keys = null;
            return try keysLine(p.a, k);
        }
        if (before != 0) return null;
        const next = p.lines.next();
        p.why.clearRetainingCapacity();
        p.ended = next == null;
        p.in_row = false;
        const l = next orelse return null;
        if (!p.lines.parts.items[@intCast(p.lines.part)].quiet) {
            try p.rows.append(p.a, .{});
            p.in_row = true;
        }
        return l.line;
    }

    fn read(c: *host.Client, a: Allocator, path: []const u8) anyerror![]u8 {
        const p = of(c);
        const all = &p.q.reads.map;
        const known: ?(?Ref) = all.get(path) orelse all.get(try files.resolve(p.a, path));
        if (known) |k| if (k) |ref| return a.dupe(u8, try ref.contents(p.a, p.d));
        const data = (if (known != null or !p.q.disk) error.FileNotFound else files.read(a, path)) catch |e| {
            if (p.q.capture) try p.reads.put(p.a, try p.a.dupe(u8, path), null);
            for (p.q.optional) |end| if (std.mem.endsWith(u8, path, end)) return a.alloc(u8, 0);
            return e;
        };
        if (p.q.capture) try p.reads.put(p.a, try p.a.dupe(u8, path), try p.d.keep(data));
        return data;
    }

    fn save(c: *host.Client, a: Allocator, all: []const files.Output, by: host.Client.Writer) anyerror!?[]const u8 {
        const p = of(c);
        const when: []const u8 = if (p.lines.part >= 0) "later" else if (by == .update) "startup" else "before";
        for (all) |f| {
            const n = files.named(f.path);
            // (what it adds to is the file as it is when it reads it)
            const old: []const u8 = if (n.op == .whole) "" else read(c, a, n.path) catch "";
            if (n.op == .cut and old.len < n.size) return try std.fmt.allocPrint(a, "cannot write {s}: it has {d} bytes, fewer than the {d} that it had", .{ n.path, old.len, n.size });
            const data = switch (n.op) {
                .whole => f.data,
                .cut => old[0..n.size],
                .add => try std.mem.concat(a, u8, &.{ old, f.data }),
            };
            const path = try p.a.dupe(u8, n.path);
            try p.writes.put(p.a, try std.fmt.allocPrint(p.a, "{s}\x00{s}", .{ path, when }), .{ path, try p.d.keep(data), when });
        }
        return null;
    }

    fn clock(c: *host.Client, now: []const u8) []const u8 {
        const p = of(c);
        const n = p.times.items.len;
        const own = p.a.dupe(u8, now) catch @panic("no memory");
        p.times.append(p.a, own) catch @panic("no memory");
        return if (p.q.clock.len > 0) p.q.clock[@min(n, p.q.clock.len - 1)] else own;
    }
};

/// What answers for a disk.Disk.
pub const Apart = struct {
    runs: disk.Runs = .{ .apart = apart, .callable = callable },
    tools: *Tools,
    modules: std.StringHashMapUnmanaged(*engine.Module) = .empty, // by hash
    started: ?struct { key: []const u8, path: []const u8, fd: std.c.fd_t } = null, // a native program's

    fn module(x: *Apart, a: Allocator, d: *disk.Disk, ref: Ref) !*engine.Module {
        if (ref.named) |_| return x.tools.ownChecker(); // (the only one yet)
        const bytes = try ref.contents(a, d);
        const key = try disk.hex(a, bytes);
        if (x.modules.get(key)) |m| return m;
        const m = try x.tools.load(try gpa.dupe(u8, bytes));
        try x.modules.put(gpa, try gpa.dupe(u8, key), m);
        return m;
    }

    fn apart(r: *disk.Runs, to: Allocator, d: *disk.Disk, about: []const u8, text: []const u8, why: *[]const u8) anyerror![]const u8 {
        const x: *Apart = @fieldParentPtr("runs", r);
        // (one call of a raisin program may ask this many times, with states of many MB)
        var arena: std.heap.ArenaAllocator = .init(gpa);
        defer arena.deinit();
        return to.dupe(u8, x.answer(arena.allocator(), d, about, text) catch |e| {
            if (e == error.Failed) why.* = std.mem.trimEnd(u8, x.tools.why, "\n");
            return e;
        });
    }

    fn answer(x: *Apart, a: Allocator, d: *disk.Disk, about: []const u8, text: []const u8) ![]const u8 {
        const q = try std.json.parseFromSliceLeaky(Asked, a, about, .{ .ignore_unknown_fields = true });
        if (q.program.named == null) {
            const bytes = try q.program.contents(a, d);
            if (about_.isNative(bytes)) return x.elsewhere(a, d, bytes, &q, about, text);
        }
        return told(try x.module(a, d, q.program), a, d, &q, text);
    }

    fn told(m: *engine.Module, a: Allocator, d: *disk.Disk, q: *const Asked, text: []const u8) ![]const u8 {
        var p = Told{ .a = a, .d = d, .q = q };
        var from: usize = 0; // in text
        for (q.parts) |part| {
            try p.lines.parts.append(a, if (part.rest) |n| blk: {
                const at = from;
                for (0..n) |_| from = (std.mem.indexOfScalarPos(u8, text, from, '\n') orelse text.len - 1) + 1;
                break :blk .{ .text = text[at..from], .quiet = part.quiet };
            } else if (part.lines) |ref| .{ .text = Lines.whole(try ref.contents(a, d)), .quiet = part.quiet } else .{
                .text = if (part.then) |ref| try std.mem.concat(a, u8, &.{ part.text, std.mem.trimEnd(u8, try ref.contents(a, d), "\n") }) else part.text,
                .command = true,
                .quiet = part.quiet,
            });
        }
        const args = try ownArgs(a, q.args, &p.keys);
        const status = try engine.Program.run(m, &p.client, args, "main", &.{});
        const reads = try a.alloc(struct { []const u8, ?[]const u8 }, p.reads.count());
        for (reads, p.reads.keys(), p.reads.values()) |*one, path, key| one.* = .{ path, key };
        const counts = try a.alloc(usize, q.parts.len);
        for (counts, p.lines.parts.items) |*one, l| one.* = l.count;
        var out: std.Io.Writer.Allocating = .init(a);
        const w = &out.writer;
        try std.json.Stringify.value(.{
            .status = status,
            .ended = p.ended,
            .part = p.lines.part,
            .n = p.lines.n,
            .why = @as([]const u8, p.why.items),
            .writes = p.writes.values(),
            .reads = reads,
            .clock = @as([]const []const u8, p.times.items),
            .counts = counts,
            .state = p.state,
            .out = p.out.items.len,
        }, .{ .emit_strings_as_arrays = false }, w);
        try w.writeByte(0);
        try w.writeAll(p.out.items);
        for (p.rows.items, 0..) |*row, i| {
            if (i > 0) try w.writeByte(0);
            try w.writeAll(row.said.items);
            try w.writeByte(1);
            std.mem.replaceScalar(u8, row.err.items, 0, ' ');
            try w.writeAll(row.err.items);
        }
        return out.written();
    }

    // ---- a native program is started, and runs itself apart: it is given the question and all
    // contents that this names, and says the answer and what it kept. Both are a Head, in
    // a line, then the contents, and then the question's or the answer's text.

    /// The first argument for that.
    pub const APART = "--%apart";
    const Head = struct { about: []const u8 = "", failed: ?[]const u8 = null, given: []const struct { []const u8, usize }, rest: usize };

    fn send(a: Allocator, to: std.c.fd_t, d: *disk.Disk, keys: []const []const u8, about: []const u8, text: []const u8) !bool {
        const given = try a.alloc(struct { []const u8, usize }, keys.len);
        for (given, keys) |*g, k| g.* = .{ k, (d.given.get(k) orelse return error.NotGiven).len };
        if (!all(to, try std.fmt.allocPrint(a, "{f}\n", .{std.json.fmt(.{ .about = about, .given = given, .rest = text.len }, .{})}))) return false;
        for (keys) |k| if (!all(to, d.given.get(k).?)) return false;
        return all(to, text);
    }

    fn all(to: std.c.fd_t, bytes: []const u8) bool {
        var rest = bytes;
        while (rest.len > 0) {
            const n = std.c.write(to, rest.ptr, rest.len);
            if (n < 0 and std.c.errno(n) == .INTR) continue;
            if (n <= 0) return false;
            rest = rest[@intCast(n)..];
        }
        return true;
    }

    // What the other sent; its contents are d's then.
    fn receive(a: Allocator, from: std.c.fd_t, d: *disk.Disk) !struct { Head, []const u8 } {
        var got: std.ArrayList(u8) = .empty;
        while (true) {
            try got.ensureUnusedCapacity(a, 1 << 16);
            const n = std.c.read(from, got.unusedCapacitySlice().ptr, got.unusedCapacitySlice().len);
            if (n < 0 and std.c.errno(n) == .INTR) continue;
            if (n < 0) return error.InputOutput;
            if (n == 0) break;
            got.items.len += @intCast(n);
        }
        const b = got.items;
        const nl = std.mem.indexOfScalar(u8, b, '\n') orelse return error.EndOfStream;
        const head = try std.json.parseFromSliceLeaky(Head, a, b[0..nl], .{ .ignore_unknown_fields = true });
        var at = nl + 1;
        for (head.given) |g| {
            if (b.len - at < g[1]) return error.EndOfStream;
            _ = try d.keep(b[at..][0..g[1]]);
            at += g[1];
        }
        if (b.len - at != head.rest) return error.EndOfStream;
        return .{ head, b[at..] };
    }

    fn elsewhere(x: *Apart, a: Allocator, d: *disk.Disk, bytes: []const u8, q: *const Asked, about: []const u8, text: []const u8) ![]const u8 {
        var keys: std.StringArrayHashMapUnmanaged(void) = .empty;
        for (q.parts) |p| for ([_]?Ref{ p.then, p.lines }) |r| if (r) |y| if (y.given) |k| try keys.put(a, k, {});
        for (q.reads.map.values()) |r| if (r) |y| if (y.given) |k| try keys.put(a, k, {});
        const path = try x.startable(a, bytes);
        var child = std.process.spawn(files.io, .{ .argv = &.{ path, APART }, .stdin = .pipe, .stdout = .pipe }) catch |e|
            return x.tools.failed("a release's native program can't be started here: {s}", .{files.why(e)});
        // (it reads all before it says anything)
        _ = send(a, child.stdin.?.handle, d, keys.keys(), about, text) catch |e| {
            child.kill(files.io);
            return e;
        };
        child.stdin.?.close(files.io);
        child.stdin = null;
        const got = receive(a, child.stdout.?.handle, d) catch null;
        const end = try child.wait(files.io);
        const head, const said = got orelse return x.tools.failed("a release's native program ended before it had answered ({s} {d})", switch (end) {
            .exited => |n| .{ "exit status", @as(u32, n) },
            .signal => |s| .{ "signal", @as(u32, @intFromEnum(s)) },
            else => .{ "status", 0 },
        });
        if (head.failed) |why| return x.tools.failed("{s}", .{why});
        return said;
    }

    // (the last one is asked again, mostly)
    fn startable(x: *Apart, a: Allocator, bytes: []const u8) ![]const u8 {
        const key = try disk.hex(a, bytes);
        if (x.started) |s| {
            if (eql(u8, s.key, key)) return s.path;
            _ = std.c.close(s.fd);
            x.started = null;
        }
        const path, const fd = about_.startable(gpa, bytes) catch |e| return x.tools.failed("a release's native program can't be started here: {s}", .{files.why(e)});
        x.started = .{ .key = try gpa.dupe(u8, key), .path = path, .fd = fd };
        return path;
    }

    /// What that process does, in a native program: the exit status.
    pub fn serve(a: Allocator, m: *engine.Module) !i32 {
        _ = std.os.linux.prctl(@intFromEnum(std.os.linux.PR.SET_PDEATHSIG), @intFromEnum(std.posix.SIG.KILL), 0, 0, 0);
        var d = disk.Disk{};
        const head, const text = try receive(a, 0, &d);
        const had = d.given.count();
        const q = try std.json.parseFromSliceLeaky(Asked, a, head.about, .{ .ignore_unknown_fields = true });
        const said = told(m, a, &d, &q, text) catch |e| {
            return if (all(1, try std.fmt.allocPrint(a, "{f}\n", .{std.json.fmt(.{ .failed = files.why(e), .given = .{}, .rest = 0 }, .{})}))) 1 else 3;
        };
        return if (try send(a, 1, &d, d.given.keys()[had..], "", said)) 0 else 3;
    }

    // Does it give its host a function to call: does it import host.keep?
    fn callable(r: *disk.Runs, a: Allocator, d: *disk.Disk, about: []const u8) anyerror!bool {
        _ = r;
        const q = try std.json.parseFromSliceLeaky(struct { program: Ref }, a, about, .{ .ignore_unknown_fields = true });
        const bytes = try q.program.contents(a, d);
        if (about_.isNative(bytes)) return true;
        var parts = wasm.sections(bytes);
        while (parts.next()) |s| if (s.id == 2) return std.mem.indexOf(u8, s.body, "\x04host\x04keep") != null;
        return false;
    }
};
