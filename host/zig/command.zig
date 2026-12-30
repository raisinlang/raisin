//! The command line: host/run.mjs's, which says what each option does. What
//! this can't do yet (releases, upgrades, backups) it refuses.
const std = @import("std");
const files = @import("files.zig");
const host = @import("host.zig");
const engine = @import("engine_v8.zig");
const native = @import("native.zig");
const plain = @import("plain.zig");
const journals = @import("journal.zig");
const Raisin = @import("system.zig").Raisin;
const Tools = @import("tools.zig").Tools;

const Allocator = std.mem.Allocator;

const USAGE =
    \\usage: raisin <file.wasm> [export [args...]] [-- program args...]
    \\       raisin [--globalreassign] [--recursion] [--test] [--descriptor_set=FILE] [--starlarkcompat]
    \\              [--compiler=FILE.wasm] [--compile] [--optimize] [--forms=DIR] [--mode=play|releasable|safe]
    \\              [--journal=FILE [--savestate[=SECONDS]] [--fresh]]
    \\              [--changes[=live] [--changes_of=NAMES]] <file.ray> [export [args...]] [-- program args...]
    \\       raisin build [--globalreassign] [--recursion] [--descriptor_set=FILE] [--starlarkcompat] <file.ray> [-o PROGRAM]
    \\
;

const starts = std.mem.startsWith;
const ends = std.mem.endsWith;
const eql = std.mem.eql;
const after = plain.after;

fn say(a: Allocator, comptime f: []const u8, args: anytype) !void {
    files.put(2, try std.fmt.allocPrint(a, f, args));
}

const Options = struct {
    flags: std.ArrayList([]const u8) = .empty, // the compiler's options
    compiler: ?[]const u8 = null,
    compile_only: bool = false,
    optimize: bool = false,
    native: bool = false, // raisin build
    output: []const u8 = "",
    forms: ?[]const u8 = null,
    play: bool = false,
    journal: ?[]const u8 = null,
    save: ?u64 = null, // saved states, once the program worked for so many seconds
    fresh: bool = false,
    run: plain.Options = .{},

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
        } else if (after(x, "--mode=")) |v| {
            o.play = eql(u8, v, "play");
            if (!o.play and !eql(u8, v, "releasable") and !eql(u8, v, "safe")) return false;
        } else if (after(x, "--journal=")) |v| {
            o.journal = v;
        } else if (eql(u8, x, "--savestate")) {
            o.save = journals.SAVE_SECONDS;
        } else if (after(x, "--savestate=")) |v| {
            o.save = std.fmt.parseInt(u64, v, 10) catch return false;
        } else if (eql(u8, x, "--fresh")) {
            o.fresh = true;
        } else return o.run.take(x);
        return true;
    }

    fn flag(o: *Options, a: Allocator, x: []const u8) !bool {
        for (o.flags.items) |f| if (eql(u8, f, x)) return true;
        try o.flags.append(a, x);
        return true;
    }
};

/// The exit status.
pub fn run(args: []const [:0]const u8) !i32 {
    var arena: std.heap.ArenaAllocator = .init(std.heap.c_allocator);
    const a = arena.allocator();
    if (args.len > 0 and eql(u8, args[0], "build")) return build(a, args[1..]);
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
        try say(a, "raisin: unknown option {s} (releases, upgrades and backups need node host/run.mjs still)\n{s}", .{ before[i], USAGE });
        return 2;
    }
    if (o.run.keys == null) for (program_args.items) |x| if (after(x, "%keys=")) |k| {
        o.run.keys = k;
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
    if (o.fresh and !(o.journal != null and o.play)) {
        try say(a, "raisin: --fresh is for --mode=play on a journal (--journal=FILE)\n{s}", .{USAGE});
        return 2;
    }
    const e = engine.Engine.init();
    var t = Tools{ .a = a, .root = if (star or o.journal != null) try root(a) else "", .engine = e };
    var keeper: ?*Raisin = null;
    if (o.journal) |path| {
        if (files.exists(try std.fmt.allocPrint(a, "{s}.copies", .{path}))) {
            try say(a, "raisin: {s} is that of one of several copies of a server (raisinserve --join): a line more here would make it differ from the others'. To go on with this one alone, stop them all and remove {s}.copies and {s}.cluster\n", .{ path, path, path });
            return 1;
        }
        keeper = Raisin.start(&t, "journal") catch |x| {
            if (x != error.Failed) return x;
            files.put(2, t.why);
            return 1;
        };
        const r = keeper.?;
        journals.finish(r, a, path) catch |x| {
            try say(a, "raisin: can't use {s}: {s}\n", .{ path, if (x == error.Failed) r.why else files.why(x) });
            return 1;
        };
        if (o.play) o.journal = (journals.playOn(r, a, path, o.fresh) catch |x| {
            try say(a, "raisin: can't play on {s}: {s}\n", .{ path, if (x == error.Failed) r.why else files.why(x) });
            return 1;
        }).path;
    }
    const bytes = if (star) blk: {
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
    var p = plain.Plain{ .a = std.heap.c_allocator, .options = o.run };
    const path = o.journal orelse return engine.Program.run(module, &p.client, own.items, name, ints.items);
    const j = try journals.Journal.init(keeper.?, try .init(a, path, t.root, bytes, own.items, o.run.keys), o.save);
    p.journal = &j.link;
    const status = try engine.Program.run(module, &p.client, own.items, name, ints.items);
    j.close() catch |x| {
        try say(a, "raisin: journal {s}\n", .{if (x == error.Failed) j.r.why else files.why(x)});
        return 3;
    };
    return status;
}

/// raisin build: a program of native code, checked as when it is run, and
/// with the checker's hints, as --optimize.
fn build(a: Allocator, args: []const [:0]const u8) !i32 {
    var o = Options{ .optimize = true, .native = true };
    var file: ?[]const u8 = null;
    var output: ?[]const u8 = null;
    var i: usize = 0;
    while (i < args.len) : (i += 1) {
        const x = args[i];
        if (eql(u8, x, "-o") and i + 1 < args.len) {
            i += 1;
            output = args[i];
        } else if (starts(u8, x, "--") and try o.take(a, x)) {} else if (file == null and ends(u8, x, ".ray")) {
            file = x;
        } else {
            try say(a, "raisin build: what is {s}?\n{s}", .{ x, USAGE });
            return 2;
        }
    }
    const f = file orelse {
        files.put(2, USAGE);
        return 2;
    };
    var t = Tools{ .a = a, .root = try root(a), .engine = engine.Engine.init() };
    o.output = output orelse f[0 .. f.len - ".ray".len];
    const r = compile(a, &t, f, &o) catch |x| switch (x) {
        error.Failed => {
            files.put(2, t.why);
            return 1;
        },
        else => return x,
    };
    return r.status;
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
    const all = if (hinted) |h| try std.mem.concat(a, []const u8, &.{ flags, &.{h} }) else flags;
    if (o.native) {
        files.put(2, warnings);
        try native.build(t, file, all, o.output);
        return .{ .status = 0 };
    }
    const bytes = try t.compile(file, all);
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
