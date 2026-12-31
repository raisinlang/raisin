//! The host of the parts of raisin that are raisin programs (NOTES.md,
//! "Host code in raisin"): it calls their functions by name (system/host.ray's
//! entry), and answers what they ask: about files (disk.zig), and to run
//! compiled programs (system/programs.ray).
const std = @import("std");
const files = @import("files.zig");
const host = @import("host.zig");
const engine = @import("engine.zig").own;
const disk = @import("disk.zig");
const Apart = @import("apart.zig").Apart;
const Tools = @import("engine.zig").Tools;
const Site = @import("site.zig").Site;
const far = @import("far.zig");
const native = @import("engine.zig").native;

const Allocator = std.mem.Allocator;
const gpa = std.heap.c_allocator;
const starts = std.mem.startsWith;
const eql = std.mem.eql;

const HOST = "/%host/";
// (a native program doesn't serve another)
const Values = if (@hasDecl(engine.Program, "Values")) engine.Program.Values else void;

/// Raisin's program in one directory, dir/main.ray, and the programs that it
/// runs, journal/NAME.ray.
pub const Raisin = struct {
    client: host.Client = .{ .vtable = &.{ .write = write, .read = read, .save = save }, .keeps = .entry },
    tools: *Tools,
    program: *engine.Program = undefined,
    own: *engine.Module = undefined,
    far: if (native) ?*far.Far else void = if (native) null else {}, // where it runs, if that isn't here
    disk: *disk.Disk,
    request: []const u8 = "",
    response: ?[]const u8 = null, // these last until the next call, as why does
    err: std.ArrayList(u8) = .empty,
    arena: std.heap.ArenaAllocator = .init(gpa),
    answers: std.StringHashMapUnmanaged([]const u8) = .empty, // question -> answer, until read
    modules: std.StringHashMapUnmanaged(*engine.Module) = .empty,
    programs: Programs = .{ .module = module },
    why: []const u8 = "", // of error.Failed: what the program said, or its traceback
    body: []const u8 = "", // what it gives besides the response (these last as that does)
    later: bool = false, // is it to be called once more, once that was used?
    asked: ?*Asked = null, // by a program that asks more than those of a journal

    /// Who answers what serve/host.ray asks (serve.zig).
    pub const Asked = struct {
        values: ?*Values = null, // what another program gives it
        answer: *const fn (*Asked, Allocator, q: []const u8, data: []const u8) anyerror!?[]const u8,
        /// Before anything of the program's leaves this process: false: it may not.
        leaves: *const fn (*Asked) bool,
        print: *const fn (*Asked, []const u8) void,
        why: []const u8 = "", // of error.Failed
        site: ?*const Site = null, // the files that this program has in it
    };

    /// It stays where it is. d: what answers about files. error.Failed: tools.why says why.
    pub fn start(t: *Tools, dir: []const u8, d: *disk.Disk) !*Raisin {
        return startWith(t, dir, d, null);
    }

    pub fn startWith(t: *Tools, dir: []const u8, d: *disk.Disk, asked: ?*Asked) !*Raisin {
        const r = try gpa.create(Raisin);
        r.* = .{ .tools = t, .disk = d, .asked = asked };
        if (native and !engine.isHere()) {
            const x, const did = far.Far.start(gpa, dir, asked) catch |e| return t.failed("raisin: {s}: its process can't be started: {s}", .{ dir, files.why(e) });
            if (did.status != 0) return t.failed("raisin: {s}/main.ray: {s}", .{ dir, did.err });
            r.far = x;
            return r;
        }
        const m = try t.system(dir);
        r.own = m;
        var status: i32 = 0;
        r.program = try (if (Values != void)
            engine.Program.openWith(m, &r.client, &.{}, .{ .reads = if (asked) |x| x.values else null }, &status)
        else
            engine.Program.open(m, &r.client, &.{}, &status)) orelse
            return t.failed("raisin: {s}/main.ray: its top level failed (exit status {d}) {s}", .{ dir, status, r.err.items });
        return r;
    }

    /// functions[name](state, *args)'s value, as JSON.
    pub fn call(r: *Raisin, name: []const u8, args: anytype) ![]const u8 {
        _ = r.arena.reset(.retain_capacity);
        var text: std.Io.Writer.Allocating = .init(r.arena.allocator());
        std.json.Stringify.value(.{ .@"fn" = name, .args = args }, .{ .emit_strings_as_arrays = false }, &text.writer) catch return error.OutOfMemory;
        return r.ask(name, text.written());
    }

    /// The same, with args written as JSON.
    pub fn callWith(r: *Raisin, name: []const u8, args: []const u8) ![]const u8 {
        _ = r.arena.reset(.retain_capacity);
        return r.ask(name, try std.fmt.allocPrint(r.arena.allocator(), "{{\"fn\":\"{s}\",\"args\":{s}}}", .{ name, args }));
    }

    /// The same of two texts, which may be long: much faster to read. one has
    /// no tab.
    pub fn tell(r: *Raisin, name: []const u8, one: []const u8, two: []const u8) ![]const u8 {
        _ = r.arena.reset(.retain_capacity);
        return r.ask(name, try std.mem.concat(r.arena.allocator(), u8, &.{ "!", name, "\t", one, "\t", two }));
    }

    /// What it left to be done later, once its answer was used, and before the next call.
    pub fn rest(r: *Raisin) !void {
        if (!r.later) return;
        _ = r.ask("later", "!") catch |e| if (r.err.items.len > 0 or e != error.Failed) return e;
    }

    // (another process's, which has asked for that: how it ended)
    pub fn asks(r: *Raisin, request: []const u8) !far.Did {
        _ = r.arena.reset(.retain_capacity);
        const status = try r.runs(request);
        return .{ .status = status, .later = r.later, .response = r.response, .body = r.body, .err = r.err.items };
    }

    fn runs(r: *Raisin, request: []const u8) !i32 {
        r.request = request;
        r.response = null;
        r.err.clearRetainingCapacity();
        r.answers = .empty;
        r.body = "";
        r.later = false;
        if (native) if (r.far) |x| {
            const did = try x.ask(r.arena.allocator(), r.asked, request);
            try r.err.appendSlice(gpa, did.err);
            r.response = did.response;
            r.body = did.body;
            r.later = did.later;
            return did.status;
        };
        return r.program.again();
    }

    fn ask(r: *Raisin, name: []const u8, request: []const u8) ![]const u8 {
        const status = try r.runs(request);
        if (status == 0) if (r.response) |x| return x;
        const said = std.mem.trim(u8, r.err.items, " \n");
        // (what went wrong, if the program says so itself)
        const mark = "\nError in fail: fail: ";
        const own = if (files.env("RAISIN_TRACE") == null) std.mem.indexOf(u8, said, mark) else null;
        r.why = if (own) |i| said[i + mark.len ..] else if (said.len > 0) said else try std.fmt.allocPrint(r.arena.allocator(), "{s} failed (exit status {d})", .{ name, status });
        return error.Failed;
    }

    /// The answer as a T, in memory of a's.
    pub fn get(r: *Raisin, comptime T: type, a: Allocator, name: []const u8, args: anytype) !T {
        const text = try r.call(name, args);
        return std.json.parseFromSliceLeaky(T, a, text, .{ .allocate = .alloc_always, .ignore_unknown_fields = true }) catch |e| {
            r.why = try std.fmt.allocPrint(r.arena.allocator(), "{s}: an answer that isn't understood ({s})", .{ name, @errorName(e) });
            return error.Failed;
        };
    }

    // ---- what it asks

    fn of(c: *host.Client) *Raisin {
        return @fieldParentPtr("client", c);
    }

    fn write(c: *host.Client, to: host.Stream, b: []const u8) void {
        const r = of(c);
        if (to == .err) r.err.appendSlice(gpa, b) catch @panic("no memory");
        if (to == .out) if (r.asked) |x| if (x.leaves(x)) x.print(x, b);
    }

    fn read(c: *host.Client, a: Allocator, path: []const u8) anyerror![]u8 {
        const r = of(c);
        if (!starts(u8, path, HOST)) {
            if (r.asked) |x| if (x.site) |y| if (y.owns(path)) return a.dupe(u8, y.read(path) orelse return error.FileNotFound);
            return files.read(a, path);
        }
        if (eql(u8, path, HOST ++ "request")) return a.dupe(u8, r.request);
        const found = r.answers.fetchRemove(path) orelse return error.FileNotFound;
        return a.dupe(u8, found.value);
    }

    fn save(c: *host.Client, scratch: Allocator, all: []const files.Output, _: host.Client.Writer) anyerror!?[]const u8 {
        const r = of(c);
        const a = r.arena.allocator();
        for (all) |f| {
            if (!starts(u8, f.path, HOST)) {
                if (r.asked) |x| {
                    if (!x.leaves(x)) return "the program has ended";
                    if (x.site) |y| if (y.read(f.path)) |old| {
                        // (the program that it derives: it is this one)
                        if (!eql(u8, old, f.data)) return "it isn't what this program was built from";
                        continue;
                    };
                }
                if (try files.writeAll(scratch, &.{f})) |why| return why;
                continue;
            }
            const q = f.path[HOST.len..];
            if (eql(u8, q, "response")) {
                r.response = try a.dupe(u8, f.data);
            } else if (eql(u8, q, "body")) {
                r.body = try a.dupe(u8, f.data);
            } else if (eql(u8, q, "later")) {
                r.later = true;
            } else {
                const said = if (r.asked) |x| blk: {
                    const said = x.answer(x, a, q, f.data) catch |e| return if (e == error.Failed) x.why else files.why(e);
                    break :blk if (said) |y| try std.mem.concat(a, u8, &.{ "+", y }) else "-";
                } else if (starts(u8, q, "file/")) try r.disk.answer(a, q["file/".len..], f.data) else try std.mem.concat(a, u8, if (try r.programs.answer(a, q, f.data)) |said| &.{ "+", said } else &.{"-"});
                try r.answers.put(a, try a.dupe(u8, f.path), said);
            }
        }
        return null;
    }

    // (of those that it runs)
    fn module(p: *Programs, name: []const u8) anyerror!*engine.Module {
        const r: *Raisin = @fieldParentPtr("programs", p);
        if (r.modules.get(name)) |m| return m;
        const m = try r.tools.reactive(name);
        try r.modules.put(gpa, try gpa.dupe(u8, name), m);
        return m;
    }
};

/// The programs that one of raisin's own keeps running (system/programs.ray).
pub const Programs = struct {
    module: *const fn (*Programs, name: []const u8) anyerror!*engine.Module,
    live: std.AutoHashMapUnmanaged(u32, *Live) = .empty,
    last: u32 = 0,

    /// The answer to a question about them; null if it is about something else.
    pub fn answer(r: *Programs, a: Allocator, q: []const u8, text: []const u8) !?[]const u8 {
        const options = std.json.ParseOptions{ .ignore_unknown_fields = true };
        if (eql(u8, q, "start")) {
            const x = try std.json.parseFromSliceLeaky(struct { program: []const u8, lines: []const Line }, a, text, options);
            const l = try gpa.create(Live);
            l.* = .{ .a = a, .lines = x.lines };
            var status: i32 = 0;
            l.program = try engine.Program.open(try r.module(r, x.program), &l.client, &.{}, &status) orelse {
                const said = try l.did(a, 0, status);
                l.err.deinit(gpa);
                gpa.destroy(l);
                return said;
            };
            r.last += 1;
            try r.live.put(gpa, r.last, l);
            return try r.give(a, r.last, l);
        }
        if (eql(u8, q, "send")) {
            const x = try std.json.parseFromSliceLeaky(struct { id: u32, lines: []const Line }, a, text, options);
            const l = r.live.get(x.id) orelse return error.InvalidArgument;
            l.a = a;
            l.lines = x.lines;
            l.events = .empty;
            return try r.give(a, x.id, l);
        }
        if (eql(u8, q, "stop")) {
            r.end(try std.fmt.parseInt(u32, text, 10));
            return "";
        }
        return null;
    }

    fn give(r: *Programs, a: Allocator, id: u32, l: *Live) ![]const u8 {
        const status = try l.program.again();
        const said = try l.did(a, if (status == 0) id else 0, status);
        if (status != 0) r.end(id);
        return said;
    }

    fn end(r: *Programs, id: u32) void {
        const l = (r.live.fetchRemove(id) orelse return).value;
        l.program.close();
        l.err.deinit(gpa);
        gpa.destroy(l);
    }
};

/// The two that keep a journal: journal/main.ray, and release/main.ray, which
/// is only loaded when it is asked. They share the contents that they name.
pub const Keepers = struct {
    disk: disk.Disk = .{},
    apart: Apart,
    journal: *Raisin,
    release: ?*Raisin = null,
    why: []const u8 = "", // of error.Failed

    pub fn start(t: *Tools) !*Keepers {
        const k = try gpa.create(Keepers);
        k.* = .{ .apart = .{ .tools = t }, .journal = undefined };
        k.disk.runs = &k.apart.runs;
        k.journal = try .start(t, "journal", &k.disk);
        return k;
    }

    /// The journal's program's answer.
    pub fn ask(k: *Keepers, comptime T: type, a: Allocator, name: []const u8, args: anytype) !T {
        return k.journal.get(T, a, name, args) catch |e| return k.failed(k.journal, e);
    }

    /// The releases' program's. print: is given what it says meanwhile.
    pub fn askRelease(k: *Keepers, comptime T: type, a: Allocator, print: *const fn ([]const u8) void, name: []const u8, args: anytype) !T {
        if (k.release == null) k.release = Raisin.start(k.journal.tools, "release", &k.disk) catch |e| {
            if (e == error.Failed) k.why = std.mem.trimEnd(u8, k.journal.tools.why, "\n");
            return e;
        };
        k.disk.print = print;
        const had = k.disk.given.count();
        defer k.disk.forget(had); // (they may be many MB)
        return k.release.?.get(T, a, name, args) catch |e| return k.failed(k.release.?, e);
    }

    fn failed(k: *Keepers, r: *Raisin, e: anyerror) anyerror {
        if (e == error.Failed) k.why = r.why;
        return e;
    }
};

const Line = struct { []const u8, i32 };

// A program, kept for more lines if it has reactive variables.
const Live = struct {
    client: host.Client = .{ .vtable = &.{ .write = write, .line = line }, .keeps = .input },
    program: *engine.Program = undefined,
    a: Allocator, // for what it does
    lines: []const Line,
    events: std.ArrayList(Event) = .empty,
    err: std.ArrayList(u8) = .empty,

    const Event = struct { kind: []const u8, text: std.ArrayList(u8) = .empty };

    fn of(c: *host.Client) *Live {
        return @fieldParentPtr("client", c);
    }

    fn write(c: *host.Client, to: host.Stream, b: []const u8) void {
        const l = of(c);
        (switch (to) {
            .err => l.err.appendSlice(gpa, b),
            .out => l.note("out", b),
            .feed => l.note("host", b),
        }) catch @panic("no memory");
    }

    fn note(l: *Live, kind: []const u8, b: []const u8) !void {
        const n = l.events.items.len;
        if (n == 0 or b.len == 0 or !eql(u8, l.events.items[n - 1].kind, kind)) try l.events.append(l.a, .{ .kind = kind });
        try l.events.items[l.events.items.len - 1].text.appendSlice(l.a, b);
    }

    fn line(c: *host.Client, before: i32) anyerror!?[]const u8 {
        const l = of(c);
        if (l.lines.len == 0 or (before != 0 and l.lines[0][1] >= before)) {
            try l.note("none", "");
            return null;
        }
        try l.note("line", "");
        defer l.lines = l.lines[1..];
        return l.lines[0][0];
    }

    // What it did since the last time.
    fn did(l: *Live, a: Allocator, id: u32, status: i32) ![]const u8 {
        const events = try a.alloc(struct { []const u8, []const u8 }, l.events.items.len);
        for (events, l.events.items) |*to, e| to.* = .{ e.kind, e.text.items };
        const text = try std.fmt.allocPrint(a, "{f}", .{std.json.fmt(.{ .id = id, .status = status, .err = @as([]const u8, l.err.items), .events = events }, .{})});
        l.events = .empty;
        l.err.clearRetainingCapacity();
        return text;
    }
};
