//! A program's journal (--journal=FILE): each line of input is in FILE, on
//! disk, before the program is given it, and a start gives it all of FILE's
//! lines first, so that it has its state again. host/run.mjs says what
//! snapshots (`.snapshot`) and saved states (--savestate) are. What is done
//! to the files is decided in Raisin (journal/, called through system.zig).
const std = @import("std");
const files = @import("files.zig");
const host = @import("host.zig");
const engine = @import("engine.zig").own;
const native = @import("engine.zig").native;
const about = @import("about.zig");
const disk = @import("disk.zig");
const plain = @import("plain.zig");
const wasm = @import("wasm.zig");
const Tools = @import("engine.zig").Tools;
const Raisin = @import("system.zig").Raisin;
const Keepers = @import("system.zig").Keepers;
const apart = @import("apart.zig");
const Cluster = @import("cluster.zig").Cluster;
const Proposal = @import("copies.zig").Proposal;
const Lines = apart.Lines;
const Reads = apart.Reads;
const Recorded = apart.Recorded;

const Allocator = std.mem.Allocator;
const gpa = std.heap.c_allocator;
const eql = std.mem.eql;

pub const SAVE_SECONDS = 10;
pub const KEYS = apart.KEYS;

/// What is run on the journal.
pub const Run = struct {
    path: []const u8,
    root: []const u8, // raisin's own directory
    bytes: []const u8, // the program's Wasm
    args: []const []const u8,
    keys: ?[]const u8 = null, // as plain.zig's
    key: []const u8 = "", // tells it from other programs
    recorded: ?*Recorded = null, // it is a release, run as it was recorded
    releases: bool = false,

    /// args: with a `%keys=`, if it has one.
    pub fn init(a: Allocator, path: []const u8, root: []const u8, bytes: []const u8, args: []const []const u8) !Run {
        var keys: ?[]const u8 = null;
        const own = try apart.ownArgs(a, args, &keys);
        return .{ .path = path, .root = root, .bytes = bytes, .args = own, .keys = keys, .key = try keyOf(a, bytes, args) };
    }

    fn of(r: *const Run, inputs: ?*Recorded) apart.Of {
        return .{ .args = r.args, .keys = r.keys, .recorded = inputs };
    }
};

/// The hash of a program (its Wasm but for how it was compiled, or a native one's file), and its arguments.
pub fn keyOf(a: Allocator, bytes: []const u8, args: []const []const u8) ![]const u8 {
    const code = try disk.hex(a, if (native or about.isNative(bytes)) bytes else wasm.without(bytes, "raisin.cache"));
    return disk.hex(a, try std.fmt.allocPrint(a, "{s}{f}", .{ code, std.json.fmt(args, .{}) }));
}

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

fn with(a: Allocator, path: []const u8, of: []const u8) ![]const u8 {
    return std.mem.concat(a, u8, &.{ path, of });
}

// ---- its releases (journal/recording.ray)

const Value = std.json.Value;

/// A run of a program that isn't the current release run as it was recorded:
/// what the release that it may be has.
pub const Kind = struct {
    path: []const u8, // the journal's
    file: []const u8,
    program: []const u8, // Run's key
    bytes: []const u8, // of its Wasm: their hash
    args: []const []const u8,
    files: []const []const u8, // --release_with's
    publishes: []const []const u8,
    site: Value,
    sources: Value,
    mode: []const u8,
    replay: bool,
    anew: bool,
    recursion: bool,
    native: bool = false,
    definitions: ?[]const u8 = null, // a native one's (about.zig)
};

pub const Releases = struct {
    kind: ?Kind, // null: as recorded
    current: Value = .null, // the record of the journal's current release
    dir: []const u8 = "", // of that
    begun: bool = false, // is what is run recorded as that?
    reads: Reads = .empty, // of the program's top level, until then
    times: std.ArrayList([]const u8) = .empty,
    written: std.StringHashMapUnmanaged(void) = .empty, // the files that it wrote

    fn set(x: *Releases, a: Allocator, path: []const u8, rel: Value) !void {
        x.current = rel;
        x.dir = try dirOf(a, path, rel);
    }
};

/// The directory of release rel of the journal at path.
pub fn dirOf(a: Allocator, path: []const u8, rel: Value) ![]const u8 {
    if (rel != .object) return "";
    return std.fmt.allocPrint(a, "{s}.releases/{d}", .{ path, rel.object.get("number").?.integer });
}

/// What rel, a release's record, says that its top level read.
pub fn recorded(a: Allocator, dir: []const u8, rel: Value) !*Recorded {
    const x = try a.create(Recorded);
    x.* = .{ .dir = dir };
    const known = try std.json.parseFromValueLeaky(struct { reads: []const Read, clock: []const []const u8 }, a, rel, .{ .ignore_unknown_fields = true });
    for (known.reads) |r| try x.reads.put(a, r[0], r[1]);
    x.times = known.clock;
    return x;
}

pub fn warn(text: []const u8) void {
    files.put(2, "raisin: ");
    files.put(2, text);
}

// ---- reading it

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
        try lines.command(try std.mem.concat(gpa, u8, &.{ apart.RESTORE, state }));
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
        for (s.reads) |known| {
            const path, const key = known;
            const now = if (rd.run.recorded) |x| x.reads.get(path) orelse null else if (files.read(a, path)) |d| try disk.hex(a, d) else |_| null;
            if ((now == null) != (key == null) or (now != null and !eql(u8, now.?, key.?))) return null;
        }
        return s;
    }

    fn give(rd: Reader, a: Allocator, lines: *Lines, s: Saved) !void {
        try rd.restore(lines, try with(a, rd.run.path, ".state"), s.start, s.end - 1);
    }
};

/// Lines that give the state that the journal has now, while its own program
/// goes on: from its saved state, if use_saved and that holds.
pub fn stateNow(a: Allocator, r: *Raisin, run: *const Run, use_saved: bool, lines: *Lines) !void {
    const rd = Reader{ .r = r, .run = run };
    const through = try r.get(i64, a, "snapshot_through", .{run.path});
    const later = try r.get([]const i64, a, "segments", .{run.path});
    var seq = through;
    for (later) |n| seq = @max(seq, n);
    const state = if (use_saved) try rd.saved(a, seq) else null;
    if (state) |s| try rd.give(a, lines, s) else {
        _ = try rd.snapshot(a, lines);
        for (later) |n| if (n > through) try rd.segment(a, lines, n);
    }
    try lines.data(rd.file(gpa, run.path, if (state) |s| s.offset else 0, null) catch |e| if (e == error.FileNotFound) try gpa.alloc(u8, 0) else return e);
}

// ---- the program's journal, while it runs

pub const Journal = struct {
    link: plain.Journal = .{ .vtable = &.{ .replaying = replaying, .replay = replay, .due = due, .add = add, .snapshot = snapshot, .writes = writes, .sent = sent, .read = read, .clock = clock } },
    keepers: *Keepers,
    r: *Raisin, // the journal's
    run: Run,
    releases: ?*Releases,
    arena: std.heap.ArenaAllocator = .init(gpa),
    is_open: bool = false, // (or was it tried)
    is_running: bool = false,
    size: u64 = 0, // bytes in FILE
    seq: i64 = 0, // the last segment's number
    lines: Lines = .{}, // to replay
    begun: bool = false, // has it asked for its first line?
    restoring: bool = false, // does this program go on from a state of its own?
    /// Are its lines only on disk after settle? A server's, which calls that
    /// before anything leaves that may come of them.
    late: bool = false,
    settled: bool = true, // are they?
    /// The copies that are to agree on its lines (cluster.zig), once it has replayed them.
    cluster: ?*Cluster = null,
    leads: bool = false, // are they this copy's to propose? Else they are those that count
    proposed: std.ArrayList(Waiting) = .empty, // and not agreed on yet
    waiting: u64 = 0, // their bytes
    unsaid: std.ArrayList([]const u8) = .empty, // what was sent, which the other copies hear of with the next event (or say)
    lost: bool = false, // did this copy cease to lead, with lines that its program had? Then that has gone too far
    snapshots: ?*Snapshots = null,
    states: ?*States = null,

    // An event, or (second: "") what was sent for those before it.
    const Waiting = struct { p: ?*Proposal, second: []const u8, text: []const u8 };

    /// seconds: a saved state is due after the program worked that long; null: none are made.
    pub fn init(k: *Keepers, run: Run, releases: ?*Releases, seconds: ?u64) !*Journal {
        const j = try gpa.create(Journal);
        j.* = .{ .keepers = k, .r = k.journal, .run = run, .releases = releases };
        j.run.releases = releases != null;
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
        if (j.releases) |x| {
            const rel, const said = try j.r.get(struct { Value, []const u8 }, a, "open_recording", .{j.run.path});
            try x.set(a, j.run.path, rel);
            if (said.len > 0) warn(said);
        }
        const through = try rd.snapshot(a, &j.lines);
        const found = try j.r.get(struct { segment: i64, later: []const i64, size: u64 }, a, "open", .{ j.run.path, if (j.releases) |x| x.current != .null else false });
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
        } else {
            for (found.later) |n| try rd.segment(a, &j.lines, n);
            if (through != null) if (j.releases) |x| {
                j.restoring = if (x.kind) |kind| try j.r.get(bool, a, "goes_on", .{kind}) else true;
            };
        }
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
    fn due(l: *plain.Journal) anyerror!void {
        const j = of(l);
        j.record() catch |e| return j.failed(e, "");
        // (a saved state never has more than the journal)
        if (j.snapshots == null) if (j.states) |s| if (s.wants(j.size + j.waiting)) {
            try j.settle();
            if (j.cluster != null) _ = j.r.tell("settle", "", "") catch |e| return j.failed(e, "");
            s.save(j.size, j.seq);
        };
    }

    /// Returns once all lines so far are on disk, and what was noted as sent
    /// for them. error.Refused: link.why.
    pub fn settle(j: *Journal) !void {
        if (j.settled) return;
        if (j.cluster) |k| {
            defer j.settled = true;
            return j.agree(k);
        }
        j.settled = true;
        _ = j.r.tell("settle", "", "") catch |e| return j.failed(e, "its last lines are not kept, and were not answered");
    }

    // Returns once the copies agree on the lines proposed, which the journal has then. Only
    // their log is synced for each.
    fn agree(j: *Journal, k: *Cluster) !void {
        for (j.proposed.items) |x| {
            defer {
                gpa.free(x.second);
                gpa.free(x.text);
            }
            const p = x.p orelse {
                if (!j.lost) try j.note(x.text);
                continue;
            };
            const n = k.copies.?.agree(p);
            if (n == null) j.lost = true;
            if (j.lost) continue;
            try j.keep(x.second, x.text);
            k.given.store(n.?, .release);
        }
        j.proposed.clearRetainingCapacity();
        j.waiting = 0;
        if (j.lost) {
            j.link.why = "this copy of the server doesn't lead any more: that may have been taken, or not";
            return error.Refused;
        }
        _ = j.r.tell("settle_sent", "", "") catch |e| return j.failed(e, "what is to be sent is not noted");
    }

    fn wait(j: *Journal, p: ?*Proposal, second: []const u8, text: []const u8) !void {
        try j.proposed.append(gpa, .{ .p = p, .second = try gpa.dupe(u8, second), .text = try gpa.dupe(u8, text) });
        j.waiting += text.len + 1;
        j.settled = false;
    }

    /// Tells the other copies what this one sent for the last events.
    pub fn say(j: *Journal) !void {
        for (j.unsaid.items) |x| {
            defer gpa.free(x);
            if (j.leads) _ = try j.cluster.?.copies.?.propose(.sent, x, false);
        }
        j.unsaid.clearRetainingCapacity();
    }

    // What was sent for the events that the journal has.
    fn note(j: *Journal, said: []const u8) !void {
        _ = j.r.tell("sent", j.releases.?.dir, said) catch |e| return j.failed(e, "it was not noted as sent");
        j.settled = false;
    }

    fn keep(j: *Journal, second: []const u8, line: []const u8) !void {
        const size = j.r.tell("add_kept", second, line) catch |e| return j.failed(e, "the line was not kept");
        j.size = try std.fmt.parseInt(u64, size, 10);
    }

    /// Returns once line is on disk (late: or once settle does).
    fn add(l: *plain.Journal, line: []const u8) anyerror!void {
        const j = of(l);
        var buf: [24]u8 = undefined;
        const second = std.fmt.bufPrint(&buf, "{d}", .{@divFloor(files.now(), std.time.ns_per_s)}) catch unreachable;
        if (j.cluster) |k| {
            if (j.leads) {
                try j.say();
                try j.wait(try k.copies.?.propose(.line, line, true), second, line);
            } else try j.keep(second, line);
            if (j.states) |s| s.given();
            return;
        }
        const size = j.r.tell(if (j.late) "add_waits" else "add", second, line) catch |e| return j.failed(e, "the line was not applied");
        j.size = try std.fmt.parseInt(u64, size, 10);
        j.settled = !j.late;
        if (j.states) |s| s.given();
    }

    // The journal was replayed: if this program isn't the release it was run
    // with last, a new release begins here.
    fn record(j: *Journal) !void {
        const x = j.releases orelse return;
        if (x.begun) return;
        x.begun = true;
        const a = j.arena.allocator();
        if (x.kind) |kind| {
            const reads = try readList(a, x.reads);
            if (!try j.r.get(bool, a, "start_again", .{ kind, reads, x.times.items })) {
                _ = j.keepers.askRelease(Value, a, warn, "begin", .{ kind, x.current, reads, x.times.items, j.seq, j.size }) catch |e| {
                    if (e == error.Failed) j.r.why = j.keepers.why;
                    return e;
                };
            }
        }
        try x.set(a, j.run.path, try j.r.get(Value, a, "begun", .{}));
        j.r.disk.forget(0);
    }

    /// What was sent to other systems for the last event. false: that isn't recorded.
    fn sent(l: *plain.Journal, said: []const u8) anyerror!bool {
        const j = of(l);
        if (j.releases == null) return false;
        if (j.cluster != null and j.leads) {
            try j.wait(null, "", said);
            try j.unsaid.append(gpa, try gpa.dupe(u8, said));
        } else try j.note(said);
        if (!j.late) try j.settle();
        return true;
    }

    fn read(l: *plain.Journal, a: Allocator, path: []const u8) anyerror![]u8 {
        const j = of(l);
        if (j.run.recorded) |r| return r.read(a, path);
        const data = files.read(a, path);
        if (j.releases) |x| if (!x.begun) {
            const own = j.arena.allocator();
            try x.reads.put(own, try own.dupe(u8, path), if (data) |d| try j.r.disk.keep(d) else |_| null);
        };
        return data;
    }

    fn clock(l: *plain.Journal, now: []const u8) []const u8 {
        const j = of(l);
        if (j.run.recorded) |r| return r.clock(now);
        if (j.releases) |x| if (!x.begun) {
            const own = j.arena.allocator();
            x.times.append(own, own.dupe(u8, now) catch return now) catch {};
        };
        return now;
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
    fn writes(l: *plain.Journal, all: []const files.Output, by: host.Client.Writer) anyerror!bool {
        const j = of(l);
        if (by == .update) {
            j.open() catch |e| return j.failed(e, "");
            if (j.restoring and !j.begun) return false;
        }
        const x = j.releases orelse return true;
        const a = j.arena.allocator();
        var new: std.ArrayList([]const u8) = .empty;
        for (all) |f| {
            const path = files.named(f.path).path;
            if (x.written.contains(path)) continue;
            const own = try a.dupe(u8, path);
            try x.written.put(a, own, {});
            try new.append(a, own);
        }
        if (new.items.len == 0) return true;
        _ = j.r.call("before_write", .{new.items}) catch |e| {
            for (new.items) |p| _ = x.written.remove(p);
            return j.failed(e, "");
        };
        if (x.begun) j.r.disk.forget(0);
        return true;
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
        if (j.releases != null) _ = try j.r.call("close_recording", .{});
    }
};

fn readList(a: Allocator, reads: Reads) ![]const Read {
    const all = try a.alloc(Read, reads.count());
    for (all, reads.keys(), reads.values()) |*to, path, key| to.* = .{ path, key };
    return all;
}

// What a thread needs to run a program apart: a V8 of its own, and the journal's programs.
const Own = struct {
    r: *Raisin,
    module: *engine.Module,
    inputs: ?*Recorded, // (the program's own goes on meanwhile)

    fn init(run: *const Run, why: *[]const u8) !Own {
        const t = try gpa.create(Tools);
        errdefer why.* = t.why;
        if (native) {
            t.* = .{ .a = gpa };
            const d = try gpa.create(disk.Disk);
            d.* = .{};
            return .{ .r = try Raisin.start(t, "journal", d), .module = try t.reactive("main"), .inputs = run.recorded };
        }
        t.* = .{ .a = gpa, .root = run.root, .engine = engine.Engine.init() };
        const d = try gpa.create(disk.Disk);
        d.* = .{};
        const inputs = if (run.recorded != null) try gpa.create(Recorded) else null;
        if (inputs) |x| x.* = run.recorded.?.*;
        return .{ .r = try Raisin.start(t, "journal", d), .module = try t.load(run.bytes), .inputs = inputs };
    }
};

fn reason(e: anyerror, r: ?*Raisin, why: []const u8) []const u8 {
    if (e != error.Failed) return files.why(e);
    return if (why.len > 0) why else if (r) |x| x.why else "";
}

// ---- in a native program there can be no other of its collector, so another
// process of the same program makes them, which that thread waits for.

/// The first argument of that: "snapshot" or "state" follows, and what make takes.
pub const MAKE = "--%make=";

// How long it took (ns). error.Failed: why; error.Clock.
fn elsewhere(run: *const Run, what: []const u8, numbers: [2]i64, why: *[]const u8) !?i64 {
    var arena: std.heap.ArenaAllocator = .init(gpa);
    defer arena.deinit();
    const a = arena.allocator();
    var argv: std.ArrayList([]const u8) = .empty;
    try argv.appendSlice(a, &.{ "/proc/self/exe", try with(a, MAKE, what) });
    try argv.appendSlice(a, &.{ try std.fmt.allocPrint(a, "{d}", .{std.c.getpid()}), run.path, run.key });
    for (numbers) |n| try argv.append(a, try std.fmt.allocPrint(a, "{d}", .{n}));
    try argv.append(a, if (run.recorded) |r| r.dir else "");
    if (run.keys) |k| try argv.append(a, try with(a, KEYS, k));
    try argv.appendSlice(a, run.args);
    const got = try std.process.run(a, files.io, .{ .argv = argv.items });
    if (got.stderr.len > 0) files.put(2, got.stderr);
    if (eql(u8, got.stdout, "clock")) return error.Clock;
    if (plain.after(got.stdout, "+")) |took| return try std.fmt.parseInt(i64, took, 10);
    why.* = try gpa.dupe(u8, plain.after(got.stdout, "-") orelse "the process that made it ended early");
    return error.Failed;
}

/// What that process does: the exit status.
pub fn make(a: Allocator, what: []const u8, args: []const [:0]const u8) !i32 {
    // (without the program that waits for it, it isn't to change the journal's files)
    _ = std.os.linux.prctl(@intFromEnum(std.os.linux.PR.SET_PDEATHSIG), @intFromEnum(std.posix.SIG.KILL), 0, 0, 0);
    if (std.c.getppid() != try std.fmt.parseInt(i32, args[0], 10)) return 1;
    var own: std.ArrayList([]const u8) = .empty;
    for (args[6..]) |x| try own.append(a, x);
    var run = try Run.init(a, args[1], "", "", own.items);
    run.key = args[2];
    if (args[5].len > 0) run.recorded = try recorded(a, args[5], try std.json.parseFromSliceLeaky(Value, a, try files.read(a, try with(a, args[5], "/release.json")), .{}));
    const first = try std.fmt.parseInt(i64, args[3], 10);
    const second = try std.fmt.parseInt(i64, args[4], 10);
    var why: []const u8 = "";
    var with_: ?Own = null;
    const took = (if (eql(u8, what, "snapshot")) blk: {
        run.releases = second != 0;
        var s = Snapshots{ .run = &run };
        s.make(&with_, first, &why) catch |e| break :blk e;
        break :blk @as(?i64, 0);
    } else blk: {
        var s = States{ .run = &run, .seconds = 0 };
        break :blk s.make(&with_, @intCast(first), second, &why);
    }) catch |e| {
        files.put(1, if (e == error.Clock) "clock" else try with(a, "-", reason(e, if (with_) |o| o.r else null, why)));
        return 1;
    };
    files.put(1, try std.fmt.allocPrint(a, "+{d}", .{took orelse 0}));
    return 0;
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
            (if (native) made: {
                _ = elsewhere(s.run, "snapshot", .{ n, @intFromBool(s.run.releases) }, &why) catch |e| break :made e;
            } else s.make(&own, n, &why)) catch |e|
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
        const state = apart.stateAfter(a, own.*.?.module, s.run.of(own.*.?.inputs), &lines, false, why) catch |e| {
            why.* = try gpa.dupe(u8, why.*);
            return e;
        };
        defer r.disk.forget(0);
        _ = try r.call("take_snapshot", .{ s.run.path, n, s.run.releases, try r.disk.keep(state.text) });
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

    // Would save do anything?
    fn wants(s: *States, size: u64) bool {
        s.done();
        s.mutex.lockUncancelable(files.io);
        defer s.mutex.unlock(files.io);
        return !s.off and s.status != .asked and size > s.up_to and s.spent >= s.least(if (s.status == .made) s.took else s.cost);
    }

    fn least(s: *const States, cost: i64) i64 {
        return if (s.seconds == 0) 0 else @max(@as(i64, @intCast(s.seconds)) * std.time.ns_per_s, cost);
    }

    fn save(s: *States, size: u64, seq: i64) void {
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
        if (size <= s.up_to or s.spent < s.least(s.cost)) return;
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
            const made = if (native) elsewhere(s.run, "state", .{ @intCast(want.offset), want.seq }, &why) else s.make(&own, want.offset, want.seq, &why);
            const took = made catch |e| blk: {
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
        var got = try s.after(a, &own.*.?, rd, old, offset, why);
        // (a file changed since: the old state isn't what a replay gives now)
        if (old) |o| if (!same(o.reads, got.reads)) {
            got = try s.after(a, &own.*.?, rd, null, offset, why);
        };
        defer r.disk.forget(0);
        _ = try r.call("save_state", .{ s.run.path, offset, seq, s.run.key, try readList(a, got.reads), try r.disk.keep(got.text) });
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

    fn after(s: *States, a: Allocator, own: *const Own, rd: Reader, old: ?Saved, offset: u64, why: *[]const u8) !apart.State {
        var lines = Lines{};
        defer lines.deinit();
        if (old) |o| try rd.give(a, &lines, o) else {
            const through = try rd.snapshot(a, &lines) orelse 0;
            for (try rd.r.get([]const i64, a, "segments", .{s.run.path})) |k| if (k > through) try rd.segment(a, &lines, k);
        }
        try lines.data(try rd.file(gpa, s.run.path, if (old) |o| o.offset else 0, offset));
        return apart.stateAfter(a, own.module, s.run.of(own.inputs), &lines, true, why);
    }
};
