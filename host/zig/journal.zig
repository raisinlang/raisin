//! A program's journal (--journal=FILE): each line of input is in FILE, on
//! disk, before the program is given it, and a start gives it all of FILE's
//! lines first, so that it has its state again. host/run.mjs says what
//! snapshots (`.snapshot`) and saved states (--savestate) are. What is done
//! to the files is decided in Raisin (journal/, called through system.zig).
const std = @import("std");
const files = @import("files.zig");
const host = @import("host.zig");
const engine = @import("engine_v8.zig");
const disk = @import("disk.zig");
const plain = @import("plain.zig");
const wasm = @import("wasm.zig");
const Tools = @import("tools.zig").Tools;
const Raisin = @import("system.zig").Raisin;

const Allocator = std.mem.Allocator;
const gpa = std.heap.c_allocator;
const eql = std.mem.eql;

pub const SAVE_SECONDS = 10;

/// What is run on the journal.
pub const Run = struct {
    path: []const u8,
    root: []const u8, // raisin's own directory
    bytes: []const u8, // the program's Wasm
    args: []const []const u8,
    keys: ?[]const u8 = null, // as plain.zig's
    key: []const u8 = "", // tells it from other programs

    /// The hash of the program, but for how it was compiled, and its arguments.
    pub fn init(a: Allocator, path: []const u8, root: []const u8, bytes: []const u8, args: []const []const u8, keys: ?[]const u8) !Run {
        const with_keys = if (keys) |k| try std.mem.concat(a, []const u8, &.{ args, &.{try std.fmt.allocPrint(a, "%keys={s}", .{k})} }) else args;
        const code = try disk.hex(a, wasm.without(bytes, "raisin.cache"));
        const text = try std.fmt.allocPrint(a, "{s}{f}", .{ code, std.json.fmt(with_keys, .{}) });
        return .{ .path = path, .root = root, .bytes = bytes, .args = args, .keys = keys, .key = try disk.hex(a, text) };
    }
};

/// Finishes a change of the journal at path's files that was cut short, or
/// takes it back if it hadn't begun (unless a program that runs makes it).
/// error.Failed: r.why.
pub fn finish(r: *Raisin, a: Allocator, path: []const u8) !void {
    const running = try r.get(?struct { pid: i64 }, a, "running", .{path});
    if (running != null) return;
    for ([_][]const u8{ "", ".snapshot", ".state", ".times" }) |of| {
        if (files.exists(try std.fmt.allocPrint(a, "{s}{s}.change", .{ path, of }))) break;
    } else return;
    const did = try r.get(?[]const u8, a, "finish", .{path});
    if (did == null or !eql(u8, did.?, "taken back") or files.exists(path)) return;
    // (once, for else the program would begin a new one)
    r.why = "restoring it was cut short, and nothing is there yet: restore it again (or start once more, for a new journal)";
    return error.Failed;
}

// ---- playing: running a program on a journal to try things out (--mode=play).
// A journal that was ever run so is marked, by a file FILE.mode that says so,
// and no release can be made from it. A real one isn't touched: the program
// runs on a copy beside it, FILE.play, which is marked.

fn with(a: Allocator, path: []const u8, of: []const u8) ![]const u8 {
    return std.mem.concat(a, u8, &.{ path, of });
}

fn isThere(a: Allocator, path: []const u8) !bool {
    return files.exists(path) or files.exists(try with(a, path, ".snapshot"));
}

fn played(a: Allocator, path: []const u8) !bool {
    return files.exists(try with(a, path, ".mode")) and try isThere(a, path);
}

pub const Played = struct { path: []const u8, copy: bool };

/// The journal that a program given the one at path plays on: that itself, if it
/// is new or marked; else its copy, made now if there is none, or if fresh.
/// error.Failed: r.why.
pub fn playOn(r: *Raisin, a: Allocator, path: []const u8, fresh: bool) !Played {
    if (try played(a, path)) {
        const said = std.mem.trim(u8, try files.read(a, try with(a, path, ".mode")), " \n");
        if (!fresh) return .{ .path = path, .copy = said.len > "play ".len };
        r.why = try std.fmt.allocPrint(a, "--fresh is for a copy of a real journal, and {s} was made in play mode: remove it to begin again", .{path});
        return error.Failed;
    }
    if (!try isThere(a, path)) {
        _ = try r.call("mark_played", .{ path, true });
        return .{ .path = path, .copy = false };
    }
    const to = try with(a, path, ".play");
    if (try played(a, to) and !fresh) {
        const copy = !eql(u8, std.mem.trim(u8, try files.read(a, try with(a, to, ".mode")), " \n"), "play"); // (or else made before there was one to copy)
        files.put(2, if (copy)
            try std.fmt.allocPrint(a, "Playing on {s}, the copy of {s} that was made before (--fresh makes a new one)\n", .{ to, path })
        else
            try std.fmt.allocPrint(a, "Playing on {s}, as before (--fresh makes a copy of {s})\n", .{ to, path }));
        return .{ .path = to, .copy = copy };
    }
    if (files.exists(to)) if (try r.get(?struct { pid: i64 }, a, "running", .{to})) |x| {
        r.why = try std.fmt.allocPrint(a, "a program plays on {s} (process {d}): stop it first", .{ to, x.pid });
        return error.Failed;
    };
    _ = try r.call("copy_journal", .{ path, to });
    files.put(2, try std.fmt.allocPrint(a, "Playing on {s}, a copy of {s}, which stays as it is\n", .{ to, path }));
    return .{ .path = to, .copy = true };
}

// ---- reading it

// Lines that a program is given: the host's commands, and files' whole lines.
const Lines = struct {
    parts: std.ArrayList(Part) = .empty,
    next_part: usize = 0,

    const Part = struct { text: []const u8, command: bool, at: usize = 0, whole: []const u8 };
    const Next = struct { line: []const u8, command: bool };

    fn command(l: *Lines, text: []const u8) !void {
        try l.parts.append(gpa, .{ .text = text, .command = true, .whole = if (eql(u8, text, DUMP)) "" else text });
    }

    /// The lines of data: each is one only if it has its end, "\n".
    fn data(l: *Lines, all: []const u8) !void {
        const end = if (std.mem.lastIndexOfScalar(u8, all, '\n')) |i| i + 1 else return gpa.free(all);
        try l.parts.append(gpa, .{ .text = all[0..end], .command = false, .whole = all });
    }

    fn left(l: *const Lines) bool {
        return l.next_part < l.parts.items.len;
    }

    // It is there until the one after it is asked for.
    fn next(l: *Lines) ?Next {
        if (!l.left()) return null;
        const p = &l.parts.items[l.next_part];
        if (p.command) {
            l.next_part += 1;
            return .{ .line = p.text, .command = true };
        }
        const end = std.mem.indexOfScalarPos(u8, p.text, p.at, '\n').?;
        defer {
            p.at = end + 1;
            if (p.at == p.text.len) l.next_part += 1;
        }
        return .{ .line = p.text[p.at..end], .command = false };
    }

    fn drop(l: *Lines) void {
        l.next_part = l.parts.items.len;
    }

    fn deinit(l: *Lines) void {
        for (l.parts.items) |p| gpa.free(p.whole);
        l.parts.deinit(gpa);
    }
};

const DUMP = "\x00dump";

const Snapshot = struct { through: i64, start: u64, end: u64 };
const Saved = struct { offset: u64, reads: []const Read, start: u64, end: u64 };
const Read = struct { []const u8, ?[]const u8 };

// Reads the files of the journal.
const Reader = struct {
    r: *Raisin,
    run: *const Run,

    fn file(rd: Reader, a: Allocator, path: []const u8, from: u64, to: ?u64) ![]u8 {
        const got = try disk.part(a, path, from, to) orelse return error.FileNotFound;
        if (to) |t| if (got.len < t -| from) {
            rd.r.why = "a file of the journal is shorter than it was";
            return error.Failed;
        };
        return got;
    }

    fn restore(rd: Reader, lines: *Lines, path: []const u8, from: u64, to: u64) !void {
        const state = try rd.file(gpa, path, from, to);
        defer gpa.free(state);
        try lines.command(try std.mem.concat(gpa, u8, &.{ "\x00restore ", state }));
    }

    // What the snapshot holds: through which segment.
    fn snapshot(rd: Reader, a: Allocator, lines: *Lines) !?i64 {
        const path = try with(a, rd.run.path, ".snapshot");
        const s = try rd.r.get(?Snapshot, a, "read_snapshot", .{path}) orelse return null;
        try rd.restore(lines, path, s.start, s.end - 1);
        return s.through;
    }

    fn segment(rd: Reader, a: Allocator, lines: *Lines, n: i64) !void {
        try lines.data(try rd.file(gpa, try std.fmt.allocPrint(a, "{s}.{d}", .{ rd.run.path, n }), 0, null));
    }

    // The saved state, if it can stand for a replay.
    fn saved(rd: Reader, a: Allocator, seq: i64) !?Saved {
        const s = try rd.r.get(?Saved, a, "read_state", .{ rd.run.path, seq, rd.run.key }) orelse return null;
        for (s.reads) |x| {
            const path, const key = x;
            const now = if (files.read(a, path)) |d| try disk.hex(a, d) else |_| null;
            if ((now == null) != (key == null) or (now != null and !eql(u8, now.?, key.?))) return null;
        }
        return s;
    }

    fn give(rd: Reader, a: Allocator, lines: *Lines, s: Saved) !void {
        try rd.restore(lines, try with(a, rd.run.path, ".state"), s.start, s.end - 1);
    }
};

// ---- the program's journal, while it runs

pub const Journal = struct {
    link: plain.Journal = .{ .vtable = &.{ .replaying = replaying, .replay = replay, .due = due, .add = add, .snapshot = snapshot, .writes = writes } },
    r: *Raisin,
    run: Run,
    arena: std.heap.ArenaAllocator = .init(gpa),
    is_open: bool = false, // (or was it tried)
    is_running: bool = false,
    size: u64 = 0, // bytes in FILE
    seq: i64 = 0, // the last segment's number
    lines: Lines = .{}, // to replay
    begun: bool = false, // has it asked for its first line?
    restoring: bool = false, // does this program go on from a state of its own?
    snapshots: ?*Snapshots = null,
    states: ?*States = null,

    /// seconds: a saved state is due after the program worked that long; null: none are made.
    pub fn init(r: *Raisin, run: Run, seconds: ?u64) !*Journal {
        const j = try gpa.create(Journal);
        j.* = .{ .r = r, .run = run };
        if (seconds) |s| {
            j.states = try gpa.create(States);
            j.states.?.* = .{ .run = &j.run, .seconds = s };
        }
        return j;
    }

    fn of(l: *plain.Journal) *Journal {
        return @fieldParentPtr("link", l);
    }

    // For anything that goes wrong: the program can't go on.
    fn failed(j: *Journal, e: anyerror, what: []const u8) anyerror {
        const why = if (e == error.Failed) j.r.why else files.why(e);
        j.link.why = if (what.len > 0)
            try std.fmt.allocPrint(gpa, "journal {s} ({s})", .{ why, what })
        else
            try gpa.dupe(u8, why);
        return error.Refused;
    }

    fn open(j: *Journal) !void {
        if (j.is_open) return;
        j.is_open = true;
        const a = j.arena.allocator();
        const rd = Reader{ .r = j.r, .run = &j.run };
        _ = try rd.snapshot(a, &j.lines);
        const found = try j.r.get(struct { segment: i64, later: []const i64, size: u64 }, a, "open", .{ j.run.path, false });
        j.is_running = true;
        j.size = found.size;
        j.seq = found.segment;
        const state = if (j.states != null) try rd.saved(a, j.seq) else null;
        if (state) |s| {
            // (in place of the lines it holds)
            j.lines.deinit();
            j.lines = .{};
            try rd.give(a, &j.lines, s);
            j.states.?.up_to = s.offset;
            j.restoring = true;
        } else for (found.later) |n| try rd.segment(a, &j.lines, n);
        try j.lines.data(try rd.file(gpa, j.run.path, if (state) |s| s.offset else 0, j.size));
    }

    /// Are there lines that it still has to be given?
    fn replaying(l: *plain.Journal) anyerror!bool {
        const j = of(l);
        j.open() catch |e| return j.failed(e, "");
        return j.lines.left();
    }

    fn replay(l: *plain.Journal) anyerror!?[]const u8 {
        const j = of(l);
        j.open() catch |e| return j.failed(e, "");
        j.begun = true;
        if (j.states) |s| s.done();
        const next = j.lines.next() orelse return null;
        if (!next.command) if (j.states) |s| s.given();
        return next.line;
    }

    /// The program is done with all lines so far.
    fn due(l: *plain.Journal) void {
        const j = of(l);
        if (j.snapshots == null) if (j.states) |s| s.save(j.size, j.seq);
    }

    /// Returns once line is on disk.
    fn add(l: *plain.Journal, line: []const u8) anyerror!void {
        const j = of(l);
        var buf: [24]u8 = undefined;
        const second = std.fmt.bufPrint(&buf, "{d}", .{@divFloor(files.now(), std.time.ns_per_s)}) catch unreachable;
        const size = j.r.tell("add", second, line) catch |e| return j.failed(e, "the line was not applied");
        j.size = try std.fmt.parseInt(u64, size, 10);
        if (j.states) |s| s.given();
    }

    /// The journal so far becomes a segment, and a thread is asked for a
    /// snapshot up to it.
    fn snapshot(l: *plain.Journal) anyerror!void {
        const j = of(l);
        const n = j.r.get(?i64, j.arena.allocator(), "rotate", .{}) catch |e| return j.failed(e, "");
        j.seq = n orelse return; // (nothing since the last one)
        j.size = 0;
        if (j.snapshots == null) {
            j.snapshots = try gpa.create(Snapshots);
            j.snapshots.?.* = .{ .run = &j.run };
            j.snapshots.?.thread = try .spawn(.{ .stack_size = engine.STACK + (2 << 20) }, Snapshots.work, .{j.snapshots.?});
        }
        j.snapshots.?.ask(j.seq);
    }

    /// May the program's files be written? What startup's values wrote: a
    /// state restored next has others, whose files were written when they
    /// were computed.
    fn writes(l: *plain.Journal, by: host.Client.Writer) anyerror!bool {
        const j = of(l);
        if (by != .update) return true;
        j.open() catch |e| return j.failed(e, "");
        return !j.restoring or j.begun;
    }

    /// Once the program is done. The snapshots that were asked for are made
    /// first; a saved state that isn't finished isn't missed.
    pub fn close(j: *Journal) !void {
        defer if (j.snapshots) |s| {
            s.ask(-1);
            s.thread.join();
        };
        if (j.is_running) {
            _ = try j.r.call("settle", .{});
            _ = try j.r.call("close", .{});
        }
    }
};

// ---- a program run apart, for its state

const Reads = std.StringArrayHashMapUnmanaged(?[]const u8);

const Apart = struct {
    client: host.Client = .{ .vtable = &.{ .write = write, .line = line, .read = read, .save = save, .clock = clock } },
    a: Allocator,
    lines: *Lines,
    keys: ?[]const u8,
    dumping: bool = false,
    out: std.ArrayList(u8) = .empty,
    err: std.ArrayList(u8) = .empty,
    reads: Reads = .empty, // what its top level read, and its hash
    clocked: bool = false,
    since: ?i64 = null,
    spent: i64 = 0, // ns, for the lines, without restoring a state and writing it

    fn of(c: *host.Client) *Apart {
        return @fieldParentPtr("client", c);
    }
    // (its output is dropped)
    fn write(c: *host.Client, to: host.Stream, b: []const u8) void {
        const p = of(c);
        if (!p.dumping or to == .out) return;
        (if (to == .err) p.err.appendSlice(p.a, b) else p.out.appendSlice(p.a, b)) catch @panic("no memory");
    }
    fn read(c: *host.Client, a: Allocator, path: []const u8) anyerror![]u8 {
        const p = of(c);
        const data = files.read(a, path) catch |e| {
            try p.reads.put(p.a, try p.a.dupe(u8, path), null);
            return e;
        };
        try p.reads.put(p.a, try p.a.dupe(u8, path), try disk.hex(p.a, data));
        return data;
    }
    // (the program did that already)
    fn save(_: *host.Client, _: Allocator, _: []const files.Output, _: host.Client.Writer) anyerror!?[]const u8 {
        return null;
    }
    fn clock(c: *host.Client) void {
        const p = of(c);
        p.clocked = true;
        p.lines.drop(); // (no need to go on)
    }
    fn line(c: *host.Client, before: i32) anyerror!?[]const u8 {
        const p = of(c);
        if (p.keys) |k| {
            p.keys = null;
            const slash = std.mem.indexOfScalar(u8, k, '/').?;
            return try std.fmt.allocPrint(p.a, "\x00keys {s} {s}", .{ k[0..slash], k[slash + 1 ..] });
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

const State = struct { text: []const u8, reads: Reads, spent: i64 };

// The state (a line, with its "\n") of the program after lines. error.Failed:
// why; error.Clock: it reads the clock, so that a replay gives another one.
fn stateAfter(a: Allocator, m: *engine.Module, run: *const Run, lines: *Lines, why: *[]const u8) !State {
    try lines.command(DUMP);
    var p = Apart{ .a = a, .lines = lines, .keys = run.keys };
    const status = try engine.Program.run(m, &p.client, run.args, "main", &.{});
    if (p.clocked) return error.Clock;
    const prefix = "snapshot "; // (what it answers to that command)
    const out = p.out.items;
    if (status != 0 or !std.mem.startsWith(u8, out, prefix) or std.mem.indexOfScalar(u8, out, '\n') != out.len - 1) {
        const said = std.mem.trim(u8, p.err.items, " \n");
        why.* = if (said.len > 0) said[if (std.mem.lastIndexOfScalar(u8, said, '\n')) |i| i + 1 else 0..] else try std.fmt.allocPrint(a, "the program ended (exit status {d}) before its state was printed", .{status});
        return error.Failed;
    }
    return .{ .text = out[prefix.len..], .reads = p.reads, .spent = p.spent };
}

// What a thread needs to run it: a V8 of its own, and the journal's programs.
const Own = struct {
    r: *Raisin,
    module: *engine.Module,

    fn init(run: *const Run, why: *[]const u8) !Own {
        const t = try gpa.create(Tools);
        t.* = .{ .a = gpa, .root = run.root, .engine = engine.Engine.init() };
        errdefer why.* = t.why;
        return .{ .r = try Raisin.start(t, "journal"), .module = try t.load(run.bytes) };
    }
};

fn reason(e: anyerror, r: ?*Raisin, why: []const u8) []const u8 {
    if (e != error.Failed) return files.why(e);
    return if (why.len > 0) why else if (r) |x| x.why else "";
}

// ---- snapshots, made by a thread of their own, one after the other. One that
// fails (say, a reactive variable holds a function, which has no literal form)
// is reported, and nothing is removed: its segments stay, replayed on start,
// and the next snapshot takes them in.

const Snapshots = struct {
    run: *const Run,
    thread: std.Thread = undefined,
    mutex: std.Io.Mutex = .init,
    more: std.Io.Condition = .init,
    asked: i64 = 0, // up to which segment
    ending: bool = false,

    // -1: no more
    fn ask(s: *Snapshots, n: i64) void {
        s.mutex.lockUncancelable(files.io);
        defer s.mutex.unlock(files.io);
        if (n < 0) s.ending = true else s.asked = n;
        s.more.signal(files.io);
    }

    fn work(s: *Snapshots) void {
        var made: i64 = 0;
        var own: ?Own = null;
        while (true) {
            const n = blk: {
                s.mutex.lockUncancelable(files.io);
                defer s.mutex.unlock(files.io);
                while (s.asked == made and !s.ending) s.more.waitUncancelable(files.io, &s.mutex);
                if (s.asked == made) return;
                break :blk s.asked;
            };
            made = n;
            var why: []const u8 = "";
            s.make(&own, n, &why) catch |e|
                std.debug.print("raisin: snapshot of {s} failed: {s}\n", .{ s.run.path, reason(e, if (own) |o| o.r else null, why) });
        }
    }

    fn make(s: *Snapshots, own: *?Own, n: i64, why: *[]const u8) !void {
        if (own.* == null) own.* = try .init(s.run, why);
        const r = own.*.?.r;
        var arena: std.heap.ArenaAllocator = .init(gpa);
        defer arena.deinit();
        const a = arena.allocator();
        const rd = Reader{ .r = r, .run = s.run };
        var lines = Lines{};
        defer lines.deinit();
        const through = try rd.snapshot(a, &lines) orelse 0;
        if (through >= n) return; // (taken in already)
        for (try r.get([]const i64, a, "segments", .{s.run.path})) |k| if (k > through and k <= n) try rd.segment(a, &lines, k);
        const state = stateAfter(a, own.*.?.module, s.run, &lines, why) catch |e| {
            why.* = try gpa.dupe(u8, why.*);
            return e;
        };
        r.disk.given = &.{.{ .name = "state", .data = state.text }};
        defer r.disk.given = &.{};
        _ = try r.call("take_snapshot", .{ s.run.path, n, false });
    }
};

// ---- saved states: FILE.state only saves time, as the journal keeps every
// line. One is due once the program took so many seconds for the lines after
// the last one, and as long as loading and writing that one took: so they
// cost a constant factor, however long the journal.

const States = struct {
    run: *const Run,
    seconds: u64,
    up_to: u64 = 0, // how much of the journal the last one holds
    cost: i64 = 0, // how long loading and writing it took (ns)
    spent: i64 = 0, // how long the program took for the lines after it
    since: ?i64 = null, // when it was given the line that it is at
    off: bool = false,
    thread: ?std.Thread = null,
    mutex: std.Io.Mutex = .init,
    more: std.Io.Condition = .init,
    status: enum { idle, asked, made, failed } = .idle, // (with mutex, as are these)
    want: struct { offset: u64 = 0, seq: i64 = 0 } = .{},
    took: i64 = 0,

    fn given(s: *States) void {
        s.since = files.now();
    }
    fn done(s: *States) void {
        if (s.since) |t| s.spent += files.now() - t;
        s.since = null;
    }

    fn save(s: *States, size: u64, seq: i64) void {
        s.done();
        if (s.off) return;
        s.mutex.lockUncancelable(files.io);
        defer s.mutex.unlock(files.io);
        switch (s.status) {
            .asked => return,
            .failed => {
                s.off = true;
                return;
            },
            .made => {
                s.cost = s.took;
                s.status = .idle;
            },
            .idle => {},
        }
        const least: i64 = if (s.seconds == 0) 0 else @max(@as(i64, @intCast(s.seconds)) * std.time.ns_per_s, s.cost);
        if (size <= s.up_to or s.spent < least) return;
        if (s.thread == null) {
            s.thread = std.Thread.spawn(.{ .stack_size = engine.STACK + (2 << 20) }, work, .{s}) catch {
                s.off = true;
                return;
            };
            s.thread.?.detach();
        }
        s.up_to = size;
        s.spent = 0;
        s.want = .{ .offset = size, .seq = seq };
        s.status = .asked;
        s.more.signal(files.io);
    }

    fn work(s: *States) void {
        var own: ?Own = null;
        while (true) {
            const want = blk: {
                s.mutex.lockUncancelable(files.io);
                defer s.mutex.unlock(files.io);
                while (s.status != .asked) s.more.waitUncancelable(files.io, &s.mutex);
                break :blk s.want;
            };
            var why: []const u8 = "";
            const took = s.make(&own, want.offset, want.seq, &why) catch |e| blk: {
                if (e != error.Clock) std.debug.print("raisin: the state of {s} wasn't saved (a restart replays the journal): {s}\n", .{ s.run.path, reason(e, if (own) |o| o.r else null, why) });
                break :blk null;
            };
            s.mutex.lockUncancelable(files.io);
            defer s.mutex.unlock(files.io);
            s.took = took orelse 0;
            s.status = if (took == null) .failed else .made;
            if (took == null) return;
        }
    }

    // Writes FILE.state, the state after the first offset bytes of FILE, made
    // from the one before it where that still holds. Returns how long that
    // took, without the lines themselves.
    fn make(s: *States, own: *?Own, offset: u64, seq: i64, why: *[]const u8) !?i64 {
        const began = files.now();
        if (own.* == null) own.* = try .init(s.run, why);
        const r = own.*.?.r;
        var arena: std.heap.ArenaAllocator = .init(gpa);
        defer arena.deinit();
        const a = arena.allocator();
        errdefer why.* = gpa.dupe(u8, why.*) catch "";
        const rd = Reader{ .r = r, .run = s.run };
        const old = try rd.saved(a, seq);
        var got = try s.after(a, own.*.?.module, rd, old, offset, why);
        // (a file changed since: the old state isn't what a replay gives now)
        if (old) |o| if (!same(o.reads, got.reads)) {
            got = try s.after(a, own.*.?.module, rd, null, offset, why);
        };
        const reads = try a.alloc(Read, got.reads.count());
        for (reads, got.reads.keys(), got.reads.values()) |*to, path, key| to.* = .{ path, key };
        r.disk.given = &.{.{ .name = "state", .data = got.text }};
        defer r.disk.given = &.{};
        _ = try r.call("save_state", .{ s.run.path, offset, seq, s.run.key, reads, try disk.hex(a, got.text) });
        return files.now() - began - got.spent;
    }

    fn same(old: []const Read, now: Reads) bool {
        if (old.len != now.count()) return false;
        for (old, now.keys(), now.values()) |o, path, key| {
            if (!eql(u8, o[0], path) or (o[1] == null) != (key == null)) return false;
            if (key) |k| if (!eql(u8, o[1].?, k)) return false;
        }
        return true;
    }

    fn after(s: *States, a: Allocator, m: *engine.Module, rd: Reader, old: ?Saved, offset: u64, why: *[]const u8) !State {
        var lines = Lines{};
        defer lines.deinit();
        if (old) |o| try rd.give(a, &lines, o) else {
            const through = try rd.snapshot(a, &lines) orelse 0;
            for (try rd.r.get([]const i64, a, "segments", .{s.run.path})) |k| if (k > through) try rd.segment(a, &lines, k);
        }
        try lines.data(try rd.file(gpa, s.run.path, if (old) |o| o.offset else 0, offset));
        return stateAfter(a, m, s.run, &lines, why);
    }
};
