//! A question typed at a server's prompt (/admin/ask: serve/prompt.ray),
//! answered by a process of its own, on a copy of the program's state: `raisin
//! --%ask`, which serve.zig runs for each. Nothing that a question does reaches the program that
//! is served, its files or its journal, and one that takes too much is stopped.
const std = @import("std");
const files = @import("files.zig");
const host = @import("host.zig");
const apart = @import("apart.zig");
const command = @import("command.zig");
const disk = @import("disk.zig");
const engine = @import("engine_v8.zig");
const journals = @import("journal.zig");
const Raisin = @import("system.zig").Raisin;
const tools = @import("tools.zig");

const Allocator = std.mem.Allocator;
const gpa = std.heap.c_allocator;
const eql = std.mem.eql;
const starts = std.mem.startsWith;

pub const ASK = "--%ask";
const MAX_ANSWER = 16 << 20; // bytes: more is too long to send
const MAX_PRINTED = 1 << 16;

/// What it is given on standard input, as JSON. It gives {answer: its text,
/// printed} or {error: text}, and seconds, how long the question itself took.
/// The state is that of the journal's saved state, if it has one that holds,
/// and of the journal's lines after it, given to the program with the question
/// in it: a component keeps nothing, so its state is that of the program that
/// is served. The hashes of users' passwords are taken out of both before.
const Job = struct {
    path: []const u8, // the name of the program with the question in it (it isn't on disk: load()s are relative to it)
    src: []const u8, // that program: the one that is served, and in it a component that is the question
    name: []const u8, // that component
    lines: []const struct { usize, usize, []const u8, usize }, // first, last, label, line: src's lines first to last are label's, from its line on, for messages; the others are the program's
    program: []const u8, // its name in messages
    flags: []const []const u8, // the compiler's options
    templates: []const u8, // the directory of the server's (what their forms post says the types of inputs)
    journal: []const u8, // the server's
    seconds: f64 = 10,
    copy_seconds: f64 = 60,
    megabytes: usize = 1024,
};

// ---- the server's side

var asking: std.atomic.Value(bool) = .init(false);

/// What the process says to job, JSON as its answer. One question at a time.
pub fn ask(a: Allocator, job: []const u8) ![]const u8 {
    if (asking.swap(true, .acquire)) return failed(a, "another question is being answered: try again when it is done");
    defer asking.store(false, .release);
    const own = try std.process.executablePathAlloc(files.io, a);
    var child = try std.process.spawn(files.io, .{ .argv = &.{ own, ASK }, .stdin = .pipe, .stdout = .pipe });
    files.put(child.stdin.?.handle, job);
    child.stdin.?.close(files.io);
    child.stdin = null;
    var out: std.ArrayList(u8) = .empty;
    while (true) {
        const room = try out.addManyAsSlice(a, 65536);
        const n = std.c.read(child.stdout.?.handle, room.ptr, room.len);
        out.shrinkRetainingCapacity(out.items.len - room.len + @as(usize, @intCast(@max(n, 0))));
        if (n == 0 or n < 0 and std.posix.errno(n) != .INTR) break;
    }
    _ = child.wait(files.io) catch {};
    const said = std.mem.trim(u8, out.items, " \n");
    return if (try std.json.validate(a, said)) said else failed(a, "the question's process ended without an answer");
}

fn failed(a: Allocator, why: []const u8) ![]const u8 {
    return std.fmt.allocPrint(a, "{f}", .{std.json.fmt(.{ .@"error" = why }, .{})});
}

// ---- the process

// What the question is at, for the thread that ends it.
const Watch = struct {
    stage: std.atomic.Value(enum(u8) { compiling, copying, asking }) = .init(.compiling),
    since: std.atomic.Value(i64) = .init(0),
    memory: std.atomic.Value(usize) = .init(0), // when it began to ask
    ended: std.atomic.Value(bool) = .init(false),

    fn at(w: *Watch, stage: @FieldType(@FieldType(Watch, "stage"), "raw")) void {
        w.memory.store(used(), .release);
        w.since.store(files.now(), .release);
        w.stage.store(stage, .release);
    }

    fn seconds(w: *Watch) f64 {
        if (w.stage.load(.acquire) != .asking) return 0;
        return @as(f64, @floatFromInt(files.now() - w.since.load(.acquire))) / 1e9;
    }

    // Says it, and ends the process, whatever the question is doing.
    fn done(w: *Watch, what: anytype) noreturn {
        if (w.ended.swap(true, .acq_rel)) while (true) std.Io.sleep(files.io, .fromSeconds(1), .awake) catch {};
        const text = std.fmt.allocPrint(gpa, "{f}\n", .{std.json.fmt(what, .{ .emit_strings_as_arrays = false })}) catch "";
        files.put(1, text);
        std.c._exit(0);
    }

    fn stopped(w: *Watch, comptime f: []const u8, args: anytype) noreturn {
        const took = w.seconds();
        w.done(.{ .@"error" = std.fmt.allocPrint(gpa, "stopped: " ++ f, args) catch "", .seconds = took });
    }

    fn work(w: *Watch, job: *const Job) void {
        while (true) {
            std.Io.sleep(files.io, .fromMilliseconds(50), .awake) catch {};
            const stage = w.stage.load(.acquire);
            const spent = files.now() - w.since.load(.acquire);
            const limit = if (stage == .asking) job.seconds else job.copy_seconds;
            if (@as(f64, @floatFromInt(spent)) > limit * 1e9) switch (stage) {
                .compiling => w.stopped("compiling the question took over {d} seconds", .{limit}),
                .copying => w.stopped("copying the program's state took over {d} seconds", .{limit}),
                .asking => w.stopped("the question took over {d} seconds", .{limit}),
            };
            if (stage == .asking and used() -| w.memory.load(.acquire) > job.megabytes * 1000 * 1000)
                w.stopped("the question took over {d} MB of memory", .{job.megabytes});
        }
    }
};

// The most memory that this process had so far, in bytes.
fn used() usize {
    const most: usize = @intCast(@max(0, std.posix.getrusage(std.posix.rusage.SELF).maxrss));
    return if (@import("builtin").os.tag.isDarwin()) most else most * 1024;
}

pub fn run(a: Allocator) !i32 {
    var text: std.ArrayList(u8) = .empty;
    while (true) {
        const room = try text.addManyAsSlice(a, 65536);
        const n = std.c.read(0, room.ptr, room.len);
        text.shrinkRetainingCapacity(text.items.len - room.len + @as(usize, @intCast(@max(n, 0))));
        if (n == 0) break;
        if (n < 0 and std.posix.errno(n) != .INTR) return 1;
    }
    const job = try std.json.parseFromSliceLeaky(Job, a, text.items, .{ .ignore_unknown_fields = true });
    var w = Watch{};
    w.at(.compiling);
    (try std.Thread.spawn(.{}, Watch.work, .{ &w, &job })).detach();
    var q = Question{ .a = a, .job = &job, .watch = &w };
    const said = q.work() catch |e| {
        const took = w.seconds();
        w.done(.{ .@"error" = try q.readable(if (e == error.Failed) q.why else files.why(e)), .seconds = took });
    };
    const took = w.seconds();
    w.done(.{ .answer = said, .printed = q.printed.items[0..@min(q.printed.items.len, MAX_PRINTED)], .seconds = took });
}

const Question = struct {
    from: tools.Files = .{ .read = readMade },
    client: host.Client = .{ .vtable = &.{ .write = write, .line = line, .read = read, .save = save, .clock = clock } },
    a: Allocator,
    job: *const Job,
    watch: *Watch,
    why: []const u8 = "", // of error.Failed
    cwd: []const u8 = "",
    dir: []const u8 = "", // of the release
    made: std.StringHashMapUnmanaged([]const u8) = .empty, // the files that it is made of, as they were: path -> hash
    recorded: ?*apart.Recorded = null,
    keys: ?[]const u8 = null,
    lines: apart.Lines = .{},
    asked: bool = false,
    pending: std.ArrayList(u8) = .empty,
    printed: std.ArrayList(u8) = .empty,
    err: std.ArrayList(u8) = .empty,
    text: ?[]const u8 = null, // the answer

    const Release = struct {
        number: i64,
        program: []const u8,
        args: []const []const u8,
        files: []const struct { []const u8, []const u8 } = &.{},
        cwd: []const u8 = ".",
        pending: bool = false,
        start: struct { segment: i64, offset: i64, check: std.json.Value },
    };

    fn refused(q: *Question, comptime f: []const u8, args: anytype) error{ Failed, OutOfMemory } {
        q.why = try std.fmt.allocPrint(q.a, f, args);
        return error.Failed;
    }

    fn work(q: *Question) ![]const u8 {
        const a = q.a;
        const job = q.job;
        var shared = try command.Shared.init(a);
        const t = &shared.tools;
        var d = disk.Disk{};
        const r = Raisin.start(t, "journal", &d) catch |e| return if (e == error.Failed) q.refused("{s}", .{t.why}) else e;
        const rel = q.release(r) catch |e| return if (e == error.Failed) q.refused("{s}", .{r.why}) else e;
        const forms = try t.formOptions(job.templates);
        const flags = try std.mem.concat(a, []const u8, &.{ job.flags, forms });
        const checked = t.checkFrom(&q.from, job.path, try t.checkOptions(job.flags, job.templates)) catch |e| return if (e == error.Failed) q.refused("{s}", .{t.why}) else e;
        if (checked.status != .fine) return q.refused("{s}", .{checked.text});
        // (as command.zig compiles it: its pages say what is no file)
        const bytes = t.compileFrom(&q.from, job.path, flags) catch |e| return if (e == error.Failed) q.refused("{s}", .{t.why}) else e;
        const module = t.load(bytes) catch |e| return if (e == error.Failed) q.refused("{s}", .{t.why}) else e;

        q.watch.at(.copying);
        var state = journals.Run{ .path = job.journal, .root = t.root, .bytes = "", .args = &.{}, .recorded = q.recorded };
        if (rel) |x| state.key = x.program;
        journals.stateNow(a, r, &state, rel != null, &q.lines) catch |e| return if (e == error.Failed) q.refused("{s}", .{r.why}) else e;
        for (q.lines.parts.items) |*p| p.text = try withoutHashes(a, p.*);
        const args = if (rel) |x| try apart.ownArgs(a, x.args, &q.keys) else &.{};
        const status = try engine.Program.run(module, &q.client, args, "main", &.{});
        const said = q.text orelse "";
        if (starts(u8, said, "! ")) return q.refused("the question {s}", .{said[2..]});
        if (!starts(u8, said, "= ")) {
            const err = std.mem.trim(u8, q.err.items, " \n");
            return if (err.len > 0) q.refused("{s}", .{err}) else if (status != 0) q.refused("the program ended (exit status {d})", .{status}) else q.refused("there was no answer", .{});
        }
        if (said.len > MAX_ANSWER) return q.refused("the answer is too long ({d} MB)", .{(said.len + 500000) / 1000000});
        return said[2..];
    }

    // The journal's current release, if one is recorded, whose files the program is made of.
    fn release(q: *Question, r: *Raisin) !?Release {
        const a = q.a;
        const path = q.job.journal;
        const n = files.read(a, try std.fmt.allocPrint(a, "{s}.releases/current", .{path})) catch |e| return if (e == error.FileNotFound) null else e;
        q.dir = try std.fmt.allocPrint(a, "{s}.releases/{s}", .{ path, std.mem.trim(u8, n, " \n") });
        const text = try files.read(a, try std.fmt.allocPrint(a, "{s}/release.json", .{q.dir}));
        const rel = try std.json.parseFromSliceLeaky(std.json.Value, a, text, .{});
        const x = try std.json.parseFromValueLeaky(Release, a, rel, .{ .ignore_unknown_fields = true });
        if (x.pending or !try r.get(bool, a, "is_same_journal", .{ path, x.start.segment, x.start.offset, x.start.check })) return null;
        q.cwd = try files.resolve(a, x.cwd);
        for (x.files) |f| try q.made.put(a, try std.fs.path.resolve(a, &.{ q.cwd, f[0] }), f[1]);
        q.recorded = try journals.recorded(a, q.dir, rel);
        return x;
    }

    // ---- what it is made of

    fn readMade(x: *const tools.Files, a: Allocator, path: []const u8) anyerror![]u8 {
        const q: *const Question = @fieldParentPtr("from", x);
        if (eql(u8, path, q.job.path)) return a.dupe(u8, q.job.src);
        const key = q.made.get(try files.resolve(a, path)) orelse return files.read(a, path);
        return files.read(a, try std.fmt.allocPrint(a, "{s}/files/{s}", .{ q.dir, key }));
    }

    // ---- its program

    fn of(x: *host.Client) *Question {
        return @fieldParentPtr("client", x);
    }

    fn write(x: *host.Client, to: host.Stream, b: []const u8) void {
        const q = of(x);
        q.take(to, b) catch @panic("no memory");
    }

    fn take(q: *Question, to: host.Stream, b: []const u8) !void {
        switch (to) {
            .out => if (q.asked and q.printed.items.len < MAX_PRINTED) try q.printed.appendSlice(q.a, b),
            .err => try q.err.appendSlice(q.a, b),
            .feed => if (q.asked) {
                var rest = b;
                while (std.mem.indexOfScalar(u8, rest, '\n')) |i| {
                    try q.pending.appendSlice(q.a, rest[0..i]);
                    rest = rest[i + 1 ..];
                    const l = q.pending.items;
                    const head = try std.fmt.allocPrint(q.a, "answer {s} ", .{q.job.name});
                    if (starts(u8, l, head)) q.text = try q.a.dupe(u8, l[head.len..]);
                    q.pending.clearRetainingCapacity();
                }
                try q.pending.appendSlice(q.a, rest);
            },
        }
    }

    fn line(x: *host.Client, before: i32) anyerror!?[]const u8 {
        const q = of(x);
        if (q.keys) |k| {
            q.keys = null;
            return try apart.keysLine(q.a, k);
        }
        if (before != 0 or q.asked) return null;
        q.err.clearRetainingCapacity(); // (the program goes on after the lines before)
        if (q.lines.next()) |l| return l.line;
        q.asked = true;
        q.watch.at(.asking);
        return try std.fmt.allocPrint(q.a, "\x00ask {s}()", .{q.job.name});
    }

    fn read(x: *host.Client, a: Allocator, path: []const u8) anyerror![]u8 {
        const r = of(x).recorded orelse return error.AccessDenied;
        return r.read(a, path);
    }

    fn save(_: *host.Client, _: Allocator, _: []const files.Output, _: host.Client.Writer) anyerror!?[]const u8 {
        return null;
    }

    fn clock(x: *host.Client, now: []const u8) []const u8 {
        const r = of(x).recorded orelse return now;
        return r.clock(now);
    }

    // ---- messages: about the question's lines, and the program's

    const At = struct { label: []const u8, line: usize };

    fn at(q: *const Question, n: usize) At {
        for (q.job.lines) |p| if (n >= p[0] and n <= p[1]) return .{ .label = p[2], .line = n - p[0] + p[3] };
        return .{ .label = q.job.program, .line = n };
    }

    fn readable(q: *Question, text: []const u8) ![]const u8 {
        const a = q.a;
        var out: std.ArrayList(u8) = .empty;
        var shift: isize = 0;
        var all = std.mem.splitScalar(u8, text, '\n');
        while (all.next()) |l| {
            if (isCount(l)) continue;
            if (out.items.len > 0) try out.append(a, '\n');
            // an excerpt: "  12 | ..."
            const digits = std.mem.trimStart(u8, l, " ");
            const n = for (digits, 0..) |b, i| {
                if (!std.ascii.isDigit(b)) break i;
            } else 0;
            if (n > 0 and starts(u8, digits[n..], " |")) {
                const now = try std.fmt.allocPrint(a, "{d}", .{@as(usize, @intCast(@max(0, @as(isize, @intCast(try std.fmt.parseInt(usize, digits[0..n], 10))) + shift)))});
                try out.appendNTimes(a, ' ', (l.len - digits.len + n) -| now.len);
                try out.appendSlice(a, now);
                try out.appendSlice(a, digits[n..]);
                continue;
            }
            var rest = l;
            while (std.mem.indexOf(u8, rest, q.job.path)) |i| {
                try out.appendSlice(a, rest[0..i]);
                rest = rest[i + q.job.path.len ..];
                const k = if (starts(u8, rest, ":")) for (rest[1..], 0..) |b, j| {
                    if (!std.ascii.isDigit(b)) break j;
                } else rest.len - 1 else 0;
                if (k == 0) {
                    try out.appendSlice(a, q.job.program);
                    continue;
                }
                const was = try std.fmt.parseInt(usize, rest[1 .. k + 1], 10);
                const place = q.at(was);
                shift = @as(isize, @intCast(place.line)) - @as(isize, @intCast(was));
                try out.print(a, "{s}:{d}", .{ place.label, place.line });
                rest = rest[k + 1 ..];
            }
            try out.appendSlice(a, rest);
        }
        const prefix = try std.fmt.allocPrint(a, "{s} not answered: ", .{q.job.name});
        return std.mem.trim(u8, try std.mem.replaceOwned(u8, a, out.items, prefix, ""), " \n");
    }

    // "3 type errors in FILE"
    fn isCount(l: []const u8) bool {
        const n = for (l, 0..) |b, i| {
            if (!std.ascii.isDigit(b)) break i;
        } else 0;
        return n > 0 and (starts(u8, l[n..], " type error in ") or starts(u8, l[n..], " type errors in "));
    }
};

// ---- the hashes of users' passwords are taken out of the state and the lines

fn withoutHashes(a: Allocator, p: apart.Lines.Part) ![]const u8 {
    if (std.mem.indexOf(u8, p.text, HASH) == null) return p.text;
    if (p.command) if (std.mem.startsWith(u8, p.text, apart.RESTORE)) {
        const text = p.text[apart.RESTORE.len..];
        return std.mem.concat(a, u8, &.{ apart.RESTORE, try packed_(a, text) orelse try hidden(a, text) });
    };
    return hidden(a, p.text);
}

// What hash_password makes (auth.zig), wherever it was copied to.
const HASH = "pbkdf2_sha256$";

fn hidden(a: Allocator, text: []const u8) ![]const u8 {
    var out: std.ArrayList(u8) = .empty;
    var from: usize = 0;
    while (std.mem.indexOfPos(u8, text, from, HASH)) |i| {
        var at = i + HASH.len;
        const fine = for (0..3) |part| {
            const began = at;
            while (at < text.len and if (part == 0) std.ascii.isDigit(text[at]) else std.ascii.isAlphanumeric(text[at]) or std.mem.indexOfScalar(u8, "_+/=-", text[at]) != null) at += 1;
            if (at == began) break false;
            if (part < 2) {
                if (at == text.len or text[at] != '$') break false;
                at += 1;
            }
        } else true;
        try out.appendSlice(a, text[from..i]);
        try out.appendSlice(a, if (fine) "(hidden)" else HASH);
        from = if (fine) at else i + HASH.len;
    }
    try out.appendSlice(a, text[from..]);
    return out.items;
}

// A state as compiler/ext/pack.ray writes it, whose strings have their lengths
// before them; null if it isn't one.
fn packed_(a: Allocator, text: []const u8) !?[]const u8 {
    if (!starts(u8, text, "=1")) return null;
    var out: std.ArrayList(u8) = .empty;
    var from: usize = 0; // what is before it is in out
    var at: usize = 2;
    while (at < text.len) {
        const b = text[at];
        if (b == '.') {
            if (at != text.len - 1) return null;
            try out.appendSlice(a, text[from..]);
            return out.items;
        }
        const start = at;
        at += 1;
        if (std.mem.indexOfScalar(u8, "NTFZnx", b) != null) continue; // (nothing after them but another value)
        if (std.mem.indexOfScalar(u8, "idStOolme@qs", b) == null) return null;
        // a number first
        var n: usize = 0;
        var unit: usize = 1;
        while (at < text.len and text[at] < 0x40) : (at += 1) {
            n +%= (text[at] & 31) *% unit;
            unit *%= 32;
        }
        if (at == text.len) return null;
        n +%= (text[at] & 63) *% unit;
        at += 1;
        if (b != 's' and b != 'q') continue;
        if (n > text.len - at) return null;
        const s = text[at..][0..n];
        at += n;
        if (std.mem.indexOf(u8, s, HASH) == null) continue;
        const now = try hidden(a, s);
        try out.appendSlice(a, text[from .. start + 1]);
        var left = now.len;
        while (left > 63) : (left /= 32) try out.append(a, @intCast(0x20 + left % 32));
        try out.append(a, @intCast(0x40 + left));
        try out.appendSlice(a, now);
        from = at;
    }
    return null; // (cut off)
}
