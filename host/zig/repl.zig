//! `raisin repl`: a session with inputs typed one after another. What the
//! session does with an input is session/session.ray's, a program of raisin's own.
//! This answers what that asks: to run the compiler, the type checker and what
//! was compiled, all in this process. In a terminal, terminal.zig is what the
//! lines are typed in.
//!
//! How it works: "replay". The session is the list of inputs accepted so far.
//! Each new input is appended, the whole session is compiled again and run, and
//! only the output past what earlier inputs printed is shown. Programs are
//! deterministic, so replaying gives the same state; what is replayed too is
//! read_file and write_file. With reactive variables the program stays alive
//! at its end, and new values are given to it as lines of input.
const std = @import("std");
const files = @import("files.zig");
const command = @import("command.zig");
const disk = @import("disk.zig");
const engine = @import("engine_v8.zig");
const host = @import("host.zig");
const system = @import("system.zig");
const wasm = @import("wasm.zig");
const web = @import("web.zig");
const Terminal = @import("terminal.zig").Terminal;
const Tools = @import("tools.zig").Tools;

const Allocator = std.mem.Allocator;
const gpa = std.heap.c_allocator;
const eql = std.mem.eql;
const starts = std.mem.startsWith;
const ends = std.mem.endsWith;

const NAMES = "<names>"; // what the base has, as a file (tools.zig's too)
const COMPILED = "<session>"; // the session, compiled

const USAGE =
    \\usage: raisin repl [--check | --checkdefs | --nocheck] [--starlarkcompat] [--globalreassign] [--recursion]
    \\                   [--descriptor_set=FILE] [--compiler=FILE.wasm]
    \\
    \\--check (the default): each input is type checked before it runs, and one with
    \\type errors is reported and not run (as after `.check on`); --checkdefs: only
    \\inputs that define a function are, whose errors would otherwise wait for a
    \\call; --nocheck: none, but for those of a session with reactive variables.
    \\--starlarkcompat: without "contagious None" (EXTENSIONS.md), and so without
    \\reactive variables. The other options are the compiler's: without them no
    \\top-level name is bound twice (but `_`), and there are no while loops, no if and
    \\for at the top level, and no recursion, as in a file.
    \\
    \\- An expression with no effect, such as `x + 1`, is taken as `print(x + 1)`.
    \\  Another one, with a call, prints its value, unless it is None, and it is `_` then.
    \\- An input that fails isn't added to the session.
    \\- load() paths are relative to the current directory.
    \\- A line that ends in ":", an open bracket or string, or a backslash goes on after
    \\  "...". A block ends with an empty line.
    \\- Text copied from a session can be pasted, with its prompts and what it printed.
    \\- `.help` says which commands there are.
    \\
;

const Repl = struct {
    asked: system.Raisin.Asked = .{ .answer = answer, .leaves = leaves, .print = print },
    programs: system.Programs = .{ .module = module },
    tools: *Tools,
    base: *engine.Module,
    names: []const u8,
    compiled: []const u8 = "", // what the compiler wrote last
    terminal: ?*Terminal = null,

    fn of(x: *system.Raisin.Asked) *Repl {
        return @fieldParentPtr("asked", x);
    }

    fn leaves(_: *system.Raisin.Asked) bool {
        return true;
    }
    fn print(_: *system.Raisin.Asked, b: []const u8) void {
        files.put(1, b);
    }

    fn answer(x: *system.Raisin.Asked, a: Allocator, q: []const u8, arg: []const u8) anyerror!?[]const u8 {
        const r = of(x);
        if (eql(u8, q, "out")) {
            files.put(1, arg);
        } else if (eql(u8, q, "err")) {
            files.put(2, arg);
        } else if (eql(u8, q, "held")) {
            // (an input that is run as other text than was typed)
            const i = std.mem.indexOfScalar(u8, arg, 0) orelse return "";
            if (r.terminal) |t| try t.instead(arg[0..i], arg[i + 1 ..]);
        } else if (eql(u8, q, "run")) {
            return try r.run(a, arg);
        } else if (!eql(u8, q, "changed")) return r.programs.answer(a, q, arg);
        return "";
    }

    // The compiled session, as a program.
    fn module(p: *system.Programs, name: []const u8) anyerror!*engine.Module {
        const r: *Repl = @fieldParentPtr("programs", p);
        if (!eql(u8, name, COMPILED)) return error.FileNotFound;
        const m = try r.tools.load(r.compiled);
        try m.against(r.base);
        return m;
    }

    fn run(r: *Repl, a: Allocator, arg: []const u8) ![]const u8 {
        const x = try std.json.parseFromSliceLeaky(struct { program: []const u8, args: []const []const u8, files: std.json.ArrayHashMap([]const u8), optional: []const []const u8 }, a, arg, .{});
        const compiles = eql(u8, x.program, "compiler");
        if (!compiles and !eql(u8, x.program, "checker")) return said(a, -1, "", "");
        const m = (if (compiles) r.tools.ownCompilerModule() else r.tools.ownChecker()) catch |e| return if (e == error.Failed) said(a, -1, "", r.tools.why) else e;
        var one = One{ .repl = r, .a = a, .files = x.files.map, .optional = x.optional };
        const args = if (compiles) try std.mem.concat(a, []const u8, &.{ &.{"--base=" ++ NAMES}, x.args }) else x.args;
        const status = try engine.Program.run(m, &one.client, args, "main", &.{});
        return said(a, status, one.out.items, one.err.items);
    }

    fn said(a: Allocator, status: i32, out: []const u8, err: []const u8) ![]const u8 {
        return std.fmt.allocPrint(a, "{f}", .{std.json.fmt(.{ .status = status, .out = out, .err = err }, .{})});
    }
};

// The compiler or the checker, while it runs.
const One = struct {
    client: host.Client = .{ .vtable = &.{ .write = write, .read = read, .save = save } },
    repl: *Repl,
    a: Allocator,
    files: std.StringArrayHashMapUnmanaged([]const u8), // that only it sees
    optional: []const []const u8,
    out: std.ArrayList(u8) = .empty,
    err: std.ArrayList(u8) = .empty,

    fn of(c: *host.Client) *One {
        return @fieldParentPtr("client", c);
    }
    fn write(c: *host.Client, to: host.Stream, b: []const u8) void {
        const o = of(c);
        (if (to == .err) &o.err else &o.out).appendSlice(o.a, b) catch @panic("no memory");
    }
    fn read(c: *host.Client, a: Allocator, path: []const u8) anyerror![]u8 {
        const o = of(c);
        if (eql(u8, path, NAMES)) return a.dupe(u8, o.repl.names);
        if (o.files.get(path)) |text| return a.dupe(u8, text);
        return files.read(a, path) catch |e| {
            for (o.optional) |end| if (ends(u8, path, end)) return a.alloc(u8, 0);
            return e;
        };
    }
    fn save(c: *host.Client, _: Allocator, all: []const files.Output, _: host.Client.Writer) anyerror!?[]const u8 {
        // (the module's debug information refers to it, so it stays)
        of(c).repl.compiled = try gpa.dupe(u8, all[0].data);
        return null;
    }
};

pub fn run(a: Allocator, args: []const [:0]const u8) !i32 {
    var flags: std.ArrayList([]const u8) = .empty;
    var schema: std.ArrayList([]const u8) = .empty;
    var checking: []const u8 = "on";
    var other: ?[]const u8 = null;
    for (args) |x| {
        if (eql(u8, x, "--globalreassign") or eql(u8, x, "--recursion") or eql(u8, x, "--starlarkcompat")) {
            try flags.append(a, x);
        } else if (eql(u8, x, "--check")) {
            checking = "on";
        } else if (eql(u8, x, "--checkdefs")) {
            checking = "defs";
        } else if (eql(u8, x, "--nocheck")) {
            checking = "off";
        } else if (starts(u8, x, "--descriptor_set=")) {
            schema.clearRetainingCapacity();
            try schema.append(a, x);
        } else if (starts(u8, x, "--compiler=")) {
            other = x["--compiler=".len..];
        } else {
            const helps = eql(u8, x, "--help") or eql(u8, x, "-h");
            files.put(if (helps) 1 else 2, USAGE);
            return if (helps) 0 else 2;
        }
    }
    const given = [_]?[]const u8{ if (schema.items.len > 0) schema.items[0]["--descriptor_set=".len..] else null, other };
    for (given) |f| if (f) |path| if (!files.exists(path)) {
        files.put(2, try std.fmt.allocPrint(a, "raisin: {s} not found\n", .{path}));
        return 2;
    };
    var shared = try command.Shared.init(a);
    const t = &shared.tools;
    return start(a, t, flags.items, schema.items, checking, other) catch |e| {
        if (e != error.Failed) return e;
        files.put(2, std.mem.trimEnd(u8, t.why, "\n"));
        files.put(2, "\n");
        return 2;
    };
}

fn start(a: Allocator, t: *Tools, flags: []const []const u8, schema: []const []const u8, checking: []const u8, other: ?[]const u8) !i32 {
    // (the session, and the checker, are compiled by raisin's own compiler)
    var with = Tools{ .a = a, .root = t.root, .engine = t.engine };
    if (other) |path| try with.useCompiler(try files.read(a, path));
    const base = with.baseFor(flags) catch |e| {
        t.why = with.why;
        return e;
    };
    var r = Repl{ .tools = &with, .base = try t.load(base), .names = wasm.custom(base, "raisin.names").? };
    var d = disk.Disk{};
    const session = try system.Raisin.startWith(t, "session", &d, &r.asked);
    // (in the current directory, for its load() paths)
    const path = try std.fmt.allocPrintSentinel(a, ".raisin-repl-{d}.ray", .{std.c.getpid()}, 0);
    defer files.remove(path);
    var s = Session{ .raisin = session, .t = t };
    _ = try s.call("open", .{ @as([]const u8, path), COMPILED, flags, schema, false, checking });
    if (std.c.isatty(0) == 0 or std.c.isatty(1) == 0) {
        var in = Lines{};
        while (try in.next(a)) |line| if ((try s.feed(line)) == .quit) return 0;
        _ = try s.call("finish", .{});
        return 0;
    }
    var terminal = try Terminal.start(gpa, .{ .context = &s, .of = Session.pasted }, path);
    defer terminal.stop();
    r.terminal = &terminal;
    files.put(1, "raisin REPL; .help for help\n");
    var more = false;
    var indent: []const u8 = "";
    while (try terminal.line(if (more) "... " else ">>> ", indent)) |line| {
        const did = try s.feed(line);
        if (did == .quit) return 0;
        more = did == .more;
        indent = if (more) try s.indent() else "";
    }
    _ = try s.call("finish", .{});
    files.put(1, "\n");
    return 0;
}

const Session = struct {
    raisin: *system.Raisin,
    t: *Tools,

    // The function's value, as JSON, until the next call.
    fn call(s: *Session, name: []const u8, args: anytype) ![]const u8 {
        return s.raisin.call(name, args) catch |e| {
            if (e == error.Failed) s.t.why = s.raisin.why;
            return e;
        };
    }

    fn feed(s: *Session, line: []const u8) !enum { done, more, quit } {
        var arena: std.heap.ArenaAllocator = .init(gpa);
        defer arena.deinit();
        const did = try s.call("feed", .{try web.utf8(arena.allocator(), line)});
        return if (eql(u8, did, "\"more\"")) .more else if (eql(u8, did, "\"quit\"")) .quit else .done;
    }

    fn text(s: *Session, name: []const u8, x: []const u8) ![]const u8 {
        return std.json.parseFromSliceLeaky([]const u8, gpa, try s.call(name, .{x}), .{ .allocate = .alloc_always });
    }

    fn indent(s: *Session) ![]const u8 {
        const now = try std.json.parseFromSliceLeaky(struct { indent: []const u8 }, gpa, try s.call("status", .{}), .{ .allocate = .alloc_always, .ignore_unknown_fields = true });
        return now.indent;
    }

    // Text that was pasted, as the lines to type.
    fn pasted(context: *anyopaque, x: []const u8) anyerror![]const u8 {
        const s: *Session = @ptrCast(@alignCast(context));
        var arena: std.heap.ArenaAllocator = .init(gpa);
        defer arena.deinit();
        return s.text("pasted_input", try web.utf8(arena.allocator(), x));
    }
};

// The lines of standard input.
const Lines = struct {
    kept: std.ArrayList(u8) = .empty,
    from: usize = 0,
    ended: bool = false,

    // (it lasts until the next)
    fn next(l: *Lines, _: Allocator) !?[]const u8 {
        while (true) {
            const rest = l.kept.items[l.from..];
            if (std.mem.indexOfScalar(u8, rest, '\n')) |n| {
                l.from += n + 1;
                return std.mem.trimEnd(u8, rest[0..n], "\r");
            }
            if (l.ended) {
                l.from = l.kept.items.len;
                return if (rest.len > 0) rest else null;
            }
            std.mem.copyForwards(u8, l.kept.items, rest);
            l.kept.shrinkRetainingCapacity(rest.len);
            l.from = 0;
            const room = try l.kept.addManyAsSlice(gpa, 65536);
            const n = std.c.read(0, room.ptr, room.len);
            l.kept.shrinkRetainingCapacity(l.kept.items.len - room.len + @as(usize, @intCast(@max(n, 0))));
            if (n == 0 or n < 0 and std.posix.errno(n) != .INTR) l.ended = true;
        }
    }
};
