//! The command line: host/run.mjs's, which says what each option does. What
//! this can't do yet (a journal, releases) it refuses.
const std = @import("std");
const files = @import("files.zig");
const host = @import("host.zig");
const engine = @import("engine_v8.zig");
const Tools = @import("tools.zig").Tools;

const Allocator = std.mem.Allocator;

const USAGE =
    \\usage: raisin <file.wasm> [export [args...]] [-- program args...]
    \\       raisin [--globalreassign] [--recursion] [--test] [--descriptor_set=FILE] [--starlarkcompat]
    \\              [--compiler=FILE.wasm] [--compile] [--optimize] [--forms=DIR] [--mode=play|releasable|safe]
    \\              [--changes [--changes_of=NAMES]] <file.ray> [export [args...]] [-- program args...]
    \\
;

const starts = std.mem.startsWith;
const ends = std.mem.endsWith;
const eql = std.mem.eql;

fn after(a: []const u8, prefix: []const u8) ?[]const u8 {
    return if (starts(u8, a, prefix) and a.len > prefix.len) a[prefix.len..] else null;
}

fn say(a: Allocator, comptime f: []const u8, args: anytype) !void {
    files.put(2, try std.fmt.allocPrint(a, f, args));
}

const Options = struct {
    flags: std.ArrayList([]const u8) = .empty, // the compiler's options
    compiler: ?[]const u8 = null,
    compile_only: bool = false,
    optimize: bool = false,
    forms: ?[]const u8 = null,
    play: bool = false,
    changes: bool = false,
    changes_of: []const u8 = "",
    keys: ?[]const u8 = null,

    // false: that isn't one of them
    fn take(o: *Options, a: Allocator, x: []const u8) !bool {
        for ([_][]const u8{ "--globalreassign", "--recursion", "--test", "--starlarkcompat" }) |f| if (eql(u8, x, f)) return o.flag(a, x);
        if (starts(u8, x, "--descriptor_set=")) return o.flag(a, x);
        if (after(x, "--compiler=")) |v| {
            o.compiler = v;
        } else if (eql(u8, x, "--compile")) {
            o.compile_only = true;
        } else if (eql(u8, x, "--optimize")) {
            o.optimize = true;
        } else if (after(x, "--forms=")) |v| {
            o.forms = v;
        } else if (eql(u8, x, "--changes") or eql(u8, x, "--changes=live")) {
            o.changes = true; // (live: without a journal it is the same)
        } else if (after(x, "--changes_of=")) |v| {
            for (v) |c| if (!nameList(c)) return false;
            o.changes_of = v;
        } else if (after(x, "--mode=")) |v| {
            o.play = eql(u8, v, "play");
            if (!o.play and !eql(u8, v, "releasable") and !eql(u8, v, "safe")) return false;
        } else if (after(x, "--keys=")) |v| {
            const slash = std.mem.indexOfScalar(u8, v, '/') orelse return false;
            _ = std.fmt.parseInt(u64, v[0..slash], 10) catch return false;
            if ((std.fmt.parseInt(u64, v[slash + 1 ..], 10) catch return false) == 0) return false;
            o.keys = v;
        } else return false;
        return true;
    }

    fn flag(o: *Options, a: Allocator, x: []const u8) !bool {
        for (o.flags.items) |f| if (eql(u8, f, x)) return true;
        try o.flags.append(a, x);
        return true;
    }
};

fn nameList(c: u8) bool {
    return std.ascii.isAlphanumeric(c) or c == '_' or c == ',' or c == '*';
}

/// The exit status.
pub fn run(args: []const [:0]const u8) !i32 {
    var arena: std.heap.ArenaAllocator = .init(std.heap.c_allocator);
    const a = arena.allocator();
    var o = Options{};
    var program_args: std.ArrayList([]const u8) = .empty;
    const dash = for (args, 0..) |x, i| {
        if (eql(u8, x, "--")) break i;
    } else args.len;
    if (dash < args.len) for (args[dash + 1 ..]) |x| try program_args.append(a, x);
    const before = args[0..dash];
    var i: usize = 0;
    while (i < before.len and starts(u8, before[i], "--")) : (i += 1) {
        if (try o.take(a, before[i])) continue;
        try say(a, "raisin: unknown option {s} (a journal and releases need node host/run.mjs still)\n{s}", .{ before[i], USAGE });
        return 2;
    }
    if (o.keys == null) for (program_args.items) |x| if (after(x, "%keys=")) |k| {
        o.keys = k;
    };
    const file: []const u8 = if (i < before.len) before[i] else {
        files.put(2, USAGE);
        return 2;
    };
    const name: []const u8 = if (i + 1 < before.len) before[i + 1] else "main";
    var ints: std.ArrayList(i64) = .empty;
    for (before[@min(i + 2, before.len)..]) |x| try ints.append(a, std.fmt.parseInt(i64, x, 10) catch {
        try say(a, "raisin: {s} isn't a whole number, for {s}\n", .{ x, name });
        return 2;
    });
    // (plain Starlark's .star too, e.g. starlark-go's own test files)
    const star = ends(u8, file, ".ray") or ends(u8, file, ".star");
    if (!star and (o.flags.items.len > 0 or o.compiler != null or o.compile_only or o.optimize or o.forms != null)) {
        try say(a, "raisin: options are for .ray (or .star) files\n{s}", .{USAGE});
        return 2;
    }
    const e = engine.Engine.init();
    const bytes = if (star) blk: {
        var t = Tools{ .a = a, .root = try root(a), .engine = e };
        const r = compile(a, &t, file, &o) catch |x| switch (x) {
            error.Failed => {
                files.put(2, t.why);
                return 1;
            },
            else => return x,
        };
        break :blk switch (r) {
            .bytes => |b| b,
            .status => |s| return s,
        };
    } else files.read(a, file) catch |x| {
        try say(a, "raisin: {s}, open '{s}'\n", .{ files.why(x), file });
        return 1;
    };
    var why: []const u8 = "";
    const module = e.load(bytes, &why) catch {
        try say(a, "raisin: {s}\n", .{why});
        return 1;
    };
    var own: std.ArrayList([]const u8) = .empty;
    for (program_args.items) |x| if (!starts(u8, x, "%keys=")) try own.append(a, x);
    var p = Plain{ .a = std.heap.c_allocator, .keys = o.keys, .changes = o.changes, .changes_of = o.changes_of };
    return engine.Program.run(module, &p.client, own.items, name, ints.items);
}

// raisin's own directory: the one that has bin/, with this program.
fn root(a: Allocator) ![]const u8 {
    if (files.env("RAISIN_ROOT")) |r| return files.resolve(a, r);
    const bin = try std.process.executableDirPathAlloc(files.io, a);
    return std.fs.path.dirname(bin).?;
}

const Compiled = union(enum) { bytes: []const u8, status: i32 };

fn compile(a: Allocator, t: *Tools, file: []const u8, o: *Options) !Compiled {
    if (o.compiler) |c| try t.useCompiler(files.read(a, c) catch |x| {
        try say(a, "raisin: {s}, open '{s}'\n", .{ files.why(x), c });
        return .{ .status = 1 };
    });
    // (and with its pages, which say what is no file that it writes:
    // compiler/ext/files.ray)
    const forms: []const []const u8 = if (o.forms) |d| t.formOptions(d) catch |x| {
        try say(a, "raisin: {s}, scandir '{s}'\n", .{ files.why(x), d });
        return .{ .status = 1 };
    } else &.{};
    const flags = try std.mem.concat(a, []const u8, &.{ o.flags.items, forms });
    if (!files.exists(file)) {
        try say(a, "raisin: ENOENT: no such file or directory, stat '{s}'\n", .{file});
        return .{ .status = 1 };
    }
    // checked before it is compiled, so that it is compiled once: with
    // --optimize, with the checker's hints, into code as fast as its types
    // allow (NOTES.md, "Hints")
    var warnings: []const u8 = "";
    var hinted: ?[]const u8 = null;
    if (!o.compile_only or o.optimize) {
        const c = try t.check(file, o.flags.items, forms, o.optimize);
        if (c.status != .fine and !o.compile_only) {
            _ = try t.compile(file, flags); // (a compile error is told first)
            files.put(2, c.text);
            files.put(2, if (c.status == .errors) "raisin: not run: it has type errors\n" else "raisin: the type checker failed\n");
            return .{ .status = if (c.status == .errors) 1 else 3 };
        }
        if (c.status == .fine) {
            warnings = c.text;
            const h = try t.hintsPath(file, o.flags.items);
            if (o.optimize and files.exists(h)) hinted = try std.fmt.allocPrint(a, "--hints={s}", .{h});
        }
    }
    const bytes = try t.compile(file, if (hinted) |h| try std.mem.concat(a, []const u8, &.{ flags, &.{h} }) else flags);
    files.put(2, warnings);
    if (o.compile_only) return .{ .status = 0 };
    if (!o.play) {
        const written = if (ends(u8, file, ".serve.ray")) file[0 .. file.len - ".serve.ray".len] else file[0 .. std.mem.lastIndexOfScalar(u8, file, '.').?];
        const release = try std.fmt.allocPrint(a, "{s}.release", .{written});
        if (files.exists(release)) {
            try say(a, "raisin: {s} is what this program was last released as, and only node host/run.mjs can check it against that yet (--mode=play runs it all the same)\n", .{release});
            return .{ .status = 1 };
        }
    }
    return .{ .bytes = bytes };
}

/// A program on its own: its input is standard input, a line at a time.
const Plain = struct {
    client: host.Client = .{ .vtable = &.{ .write = write, .line = line } },
    a: Allocator,
    keys: ?[]const u8, // K/N: it is to give only the keys K, K + N, K + 2N... to new members
    changes: bool, // print what each update changed
    changes_of: []const u8,
    asked: bool = false,
    names: enum { no, wanted, asked } = .no, // files that it takes the names of
    told: std.ArrayList([]u8) = .empty, // lines that its own updates gave it
    given: []u8 = "", // a line that was made here, until the next is asked for
    pending: std.ArrayList(u8) = .empty, // of what it tells its host: a line's beginning
    at_start: bool = true, // of a line of its output
    input: std.ArrayList(u8) = .empty,
    from: usize = 0, // where what isn't given yet begins in input
    end: bool = false, // of standard input

    fn of(c: *host.Client) *Plain {
        return @fieldParentPtr("client", c);
    }

    fn write(c: *host.Client, to: host.Stream, b: []const u8) void {
        const p = of(c);
        switch (to) {
            .err => files.put(2, b),
            .out => if (p.changes) p.marked(b) else files.put(1, b),
            .feed => p.feed(b) catch @panic("no memory"),
        }
    }

    // The program's own lines that start with "%" get another "%" in front, so
    // that a reader can tell them from the changes.
    fn marked(p: *Plain, b: []const u8) void {
        var rest = b;
        while (rest.len > 0) {
            if (p.at_start and rest[0] == '%') files.put(1, "%");
            const n = if (std.mem.indexOfScalar(u8, rest, '\n')) |i| i + 1 else rest.len;
            files.put(1, rest[0..n]);
            p.at_start = rest[n - 1] == '\n';
            rest = rest[n..];
        }
    }

    fn feed(p: *Plain, b: []const u8) !void {
        var rest = b;
        while (std.mem.indexOfScalar(u8, rest, '\n')) |i| {
            try p.pending.appendSlice(p.a, rest[0 .. i + 1]);
            rest = rest[i + 1 ..];
            const l = p.pending.items;
            if (after(l, "write_failed ")) |x| {
                try p.told.append(p.a, try std.fmt.allocPrint(p.a, "write_failed : {s}", .{x[0 .. x.len - 1]}));
            } else if (eql(u8, l, "files\n")) {
                if (p.names == .no) p.names = .wanted;
            } else if (after(l, "give ")) |x| {
                try p.told.append(p.a, try p.a.dupe(u8, x[0 .. x.len - 1]));
            } else if (after(l, "answer ")) |x| {
                files.put(1, "%");
                files.put(1, x);
            } else if (p.changes and l[0] == '%') files.put(1, l);
            p.pending.clearRetainingCapacity();
        }
        try p.pending.appendSlice(p.a, rest);
    }

    fn give(p: *Plain, l: []u8) !void {
        p.a.free(p.given);
        p.given = l;
    }

    fn line(c: *host.Client, before: i32) ?[]const u8 {
        const p = of(c);
        return p.nextLine(before) catch @panic("no memory");
    }

    // Input applies after the program's top level: none at sync points.
    fn nextLine(p: *Plain, before: i32) !?[]const u8 {
        if (p.keys) |k| {
            p.keys = null;
            const slash = std.mem.indexOfScalar(u8, k, '/').?;
            try p.give(try std.fmt.allocPrint(p.a, "\x00keys {s} {s}", .{ k[0..slash], k[slash + 1 ..] }));
            return p.given;
        }
        if (before != 0) return null;
        if (p.changes and !p.asked) {
            p.asked = true;
            try p.give(try changesCommand(p.a, p.changes_of));
            return p.given;
        }
        if (p.names == .wanted) {
            p.names = .asked;
            return "\x00files";
        }
        while (true) {
            const own = p.told.items.len > 0;
            if (own) try p.give(p.told.orderedRemove(0));
            const l: []const u8 = if (own) p.given else (p.read() catch return null) orelse return null;
            if (!own and (starts(u8, l, ".echo ") or eql(u8, l, ".echo"))) {
                // (printed once the lines before it are done with: a caller can
                // tell from it where a line's output ends)
                files.put(1, l[@min(6, l.len)..]);
                files.put(1, "\n");
            } else if (starts(u8, l, ".ask ")) {
                try p.give(try std.fmt.allocPrint(p.a, "\x00ask {s}", .{l[5..]}));
                return p.given;
            } else if (try changesLine(p.a, l)) |x| {
                try p.give(x);
                return p.given;
            } else if (eql(u8, std.mem.trim(u8, l, " \t\r"), ".snapshot")) {
                files.put(2, "raisin: .snapshot needs a journal to keep it in (--journal=FILE): ignored\n");
            } else if (l.len > 0 and l[0] == 0) {
                files.put(2, "raisin: a line of standard input starting with a NUL byte: ignored\n");
            } else return l;
        }
    }

    // `.changes a,b`: from now on the changes of those variables only
    // (`.changes`: of all), after their values.
    fn changesLine(a: Allocator, l: []const u8) !?[]u8 {
        if (eql(u8, l, ".changes")) return try changesCommand(a, "");
        const names = after(l, ".changes ") orelse return null;
        for (names) |c| if (!nameList(c)) return null;
        return try changesCommand(a, names);
    }

    fn changesCommand(a: Allocator, names: []const u8) ![]u8 {
        return std.fmt.allocPrint(a, "\x00changes{s}{s}", .{ if (names.len > 0) " " else "", names });
    }

    // Standard input's next line, without "\n" or "\r\n"; null at its end.
    fn read(p: *Plain) !?[]const u8 {
        var searched = p.from;
        while (true) {
            const have = p.input.items;
            const nl = std.mem.indexOfScalarPos(u8, have, searched, '\n');
            if (nl != null or (p.end and have.len > p.from)) {
                const l = have[p.from .. nl orelse have.len];
                p.from = if (nl) |n| n + 1 else have.len;
                return if (l.len > 0 and l[l.len - 1] == '\r') l[0 .. l.len - 1] else l;
            }
            if (p.end) return null;
            if (p.from > 0) {
                std.mem.copyForwards(u8, p.input.items, have[p.from..]);
                p.input.shrinkRetainingCapacity(have.len - p.from);
                p.from = 0;
            }
            searched = p.input.items.len;
            const room = try p.input.addManyAsSlice(p.a, 65536);
            const n = std.c.read(0, room.ptr, room.len);
            p.input.shrinkRetainingCapacity(searched + @as(usize, @intCast(@max(n, 0))));
            if (n == 0) p.end = true;
            if (n < 0) switch (std.posix.errno(n)) {
                .INTR => {},
                .AGAIN => files.wait(0, std.posix.POLL.IN), // non-blocking stdin with nothing yet
                else => return error.InputOutput,
            };
        }
    }
};
