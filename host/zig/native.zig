//! "raisin build": a program as one file of native code (design/native.md).
//! compiler/native.ray translates it to Zig, native/build.sh compiles that, and
//! puts it together with the base that it is compiled against, the host, the
//! collector and the journal's own programs, which are only compiled when they changed.
const std = @import("std");
const files = @import("files.zig");
const Tools = @import("tools.zig").Tools;
const About = @import("about.zig").About;
const Site = @import("site.zig").Site;

const Unit = struct { name: []const u8, source: []const u8 }; // (native/common.zig)

/// In a process that stays ("raisin build --quick", quick.zig): the program is translated and linked by Zig's own
/// compiler, which stays too, in a fraction of the time. What it is linked with is as here.
pub var quick: ?*@import("quick.zig").Quick = null;

/// Writes the program built from file, compiled with flags, to output.
/// error.Failed: t.why says why not.
/// options: the checker's. site: what a server is served from.
pub fn build(t: *Tools, file: []const u8, flags: []const []const u8, options: []const []const u8, site: ?Site, output: []const u8) !void {
    const a = t.a;
    const source = if (quick) |q| try q.translate(t, file, flags) else try t.translate(file, flags, "main");
    const base = try keptBase(t);
    const dir = try std.fmt.allocPrint(a, "{s}.build{d}", .{ output, std.c.getpid() });
    defer if (files.env("RAISIN_KEEP") == null) std.Io.Dir.cwd().deleteTree(files.io, dir) catch {};
    // (only a program with reactive variables can have a journal)
    var more: std.ArrayList([]const u8) = .empty;
    const reactive = std.mem.indexOf(u8, source, "f f_prelude._r_start\"") != null;
    if (reactive) try more.append(a, try kept(t, "journal", &JOURNAL, base));
    if (site != null) for ([_][]const u8{ try kept(t, "serve", &SERVE, base), try kept(t, "cluster", &CLUSTER, base) }) |x| try more.append(a, x);
    const made = try std.fmt.allocPrint(a, "{s}/program", .{dir});
    if (quick) |q| {
        try std.Io.Dir.cwd().createDirPath(files.io, dir);
        try q.link(t, source, if (site != null) "serve" else "main", more.items, made);
    } else {
        try more.append(a, base);
        try compile(t, dir, base, &.{.{ .name = "main", .source = source }});
        try script(t, try std.mem.concat(a, []const u8, &.{ &.{ "program", dir, if (site != null) "serve" else "main" }, more.items }));
    }
    if (reactive or site != null) {
        const about = About{ .file = file, .definitions = try t.definitions(file, options), .recursion = for (flags) |f| {
            if (std.mem.eql(u8, f, "--recursion")) break true;
        } else false, .site = site };
        try about.write(a, made);
    }
    try files.rename(made, output);
}

// Compiles units to objects in dir, which it makes. base: where the base is that they were
// compiled against (keptBase), or null.
fn compile(t: *Tools, dir: []const u8, base: ?[]const u8, units: []const Unit) !void {
    try std.Io.Dir.cwd().createDirPath(files.io, dir);
    const cpus = std.Thread.getCpuCount() catch 1;
    for (units) |u| {
        const count = if (if (std.mem.eql(u8, u.name, "main")) files.env("PARTS") else null) |n| try std.fmt.parseInt(usize, n, 10) else @min(32, @max(@min(cpus, u.source.len / 1_000_000 + 1), u.source.len / PART));
        for (0..count) |i| {
            const part = try std.fmt.allocPrint(t.a, "{s}/{s}-{d}", .{ dir, u.name, i });
            try std.Io.Dir.cwd().createDirPath(files.io, part);
            try files.write(try std.fmt.allocPrint(t.a, "{s}/prog.zig", .{part}), try partOf(t.a, u.source, i, count));
            try writeOwn(t, part, u.name, i, count);
        }
    }
    try script(t, if (base) |b| &.{ "units", dir, b } else &.{ "units", dir });
}

fn writeOwn(t: *Tools, dir: []const u8, name: []const u8, part: usize, count: usize) !void {
    try files.write(try std.fmt.allocPrint(t.a, "{s}/own.zig", .{dir}), try std.fmt.allocPrint(t.a, "pub const part = {d};\npub const count = {d};\npub const name = \"{s}\";\n{s}", .{ part, count, name, try files.read(t.a, try std.fmt.allocPrint(t.a, "{s}/host/zig/native/own.zig", .{t.root})) }));
}

// Zig needs about 35 times a part's size in memory.
const PART = 12 << 20;

// The functions of a unit that part i of count has, as own.zig's mine says, and only the types of
// the others (lib/zig.ray's zig_source marks them).
fn partOf(a: std.mem.Allocator, source: []const u8, i: usize, count: usize) ![]const u8 {
    var out: std.ArrayList(u8) = .empty;
    var rest = source;
    while (std.mem.indexOf(u8, rest, "\n//<")) |at| {
        try out.appendSlice(a, rest[0 .. at + 1]);
        rest = rest[at + 4 ..];
        const slot = try std.fmt.parseInt(usize, rest[0..std.mem.indexOfScalar(u8, rest, '\n').?], 10);
        const other = std.mem.indexOf(u8, rest, "\n//=").?;
        const end = std.mem.indexOf(u8, rest, "\n//>").?;
        try out.appendSlice(a, if (slot * count / 32 == i) rest[std.mem.indexOfScalar(u8, rest, '\n').? + 1 .. other + 1] else rest[other + 4 .. end + 1]);
        rest = rest[end + 5 ..];
    }
    try out.appendSlice(a, rest);
    return out.items;
}

pub fn script(t: *Tools, args: []const []const u8) !void {
    const build_sh = try std.fmt.allocPrint(t.a, "{s}/host/zig/native/build.sh", .{t.root});
    var child = try std.process.spawn(files.io, .{
        .argv = try std.mem.concat(t.a, []const u8, &.{ &.{ "sh", build_sh }, args }),
        .stdin = .ignore,
    });
    const end = try child.wait(files.io);
    if (end != .exited or end.exited != 0) return t.failed("raisin: building the native program failed", .{});
}

const System = struct { name: []const u8, file: []const u8, flags: []const []const u8 };
const JOURNAL = [_]System{
    .{ .name = "journal", .file = "journal/main.ray", .flags = &.{ "--test", "--recursion" } },
    .{ .name = "parts", .file = "journal/parts.ray", .flags = &.{} },
    .{ .name = "releases", .file = "journal/releases.ray", .flags = &.{} },
    .{ .name = "release", .file = "release/main.ray", .flags = &.{ "--test", "--recursion" } },
};

const SERVE = [_]System{
    .{ .name = "serve", .file = "serve/main.ray", .flags = &.{ "--test", "--recursion" } },
};

const CLUSTER = [_]System{
    .{ .name = "cluster", .file = "cluster/main.ray", .flags = &.{ "--test", "--recursion" } },
    .{ .name = "load", .file = "load/main.ray", .flags = &.{ "--test", "--recursion" } },
};

// Where the base is, compiled, with its source as the units see it that are compiled against
// it: its large functions have no code there. Making it takes a minute or more, so it is
// kept, as those programs are.
pub fn keptBase(t: *Tools) ![]const u8 {
    const a = t.a;
    const dir = try keptAt(t, "base", try t.base());
    if (files.exists(dir)) return dir;
    files.put(2, "raisin: compiling the runtime, once\n");
    const temp = try std.fmt.allocPrint(a, "{s}.{d}", .{ dir, std.c.getpid() });
    defer std.Io.Dir.cwd().deleteTree(files.io, temp) catch {};
    const source = try t.translate(try std.fmt.allocPrint(a, "{s}/lib/base.ray", .{t.root}), &.{}, "base");
    try compile(t, temp, null, &.{.{ .name = "base", .source = source }});
    try files.write(try std.fmt.allocPrint(a, "{s}/base.zig", .{temp}), try partOf(a, source, 1, 1));
    try writeOwn(t, temp, "base", 1, 1);
    return keep(t, temp, dir);
}

// Where what this translator makes of `of` is kept: in $RAISIN_CACHE, by the hash of both.
pub fn keptAt(t: *Tools, what: []const u8, of: []const u8) ![]const u8 {
    const a = t.a;
    var all: std.ArrayList(u8) = .empty;
    try all.appendSlice(a, of);
    for ([_][]const u8{ "lib/zig.ray", "compiler/native.ray", "host/zig/native/build.sh", "host/zig/native/rt.zig", "host/zig/native/own.zig", "host/zig/native/common.zig", "host/zig/native/part.zig" }) |f|
        try all.appendSlice(a, try files.read(a, try std.fmt.allocPrint(a, "{s}/{s}", .{ t.root, f })));
    // (Zig compiles for the processor that it runs on, and a home may move to another machine)
    const cpu = files.system(a, "/proc/cpuinfo") catch "";
    const flags = cpu[std.mem.indexOf(u8, cpu, "\nflags") orelse cpu.len ..];
    try all.appendSlice(a, flags[0..@min(std.mem.indexOfScalarPos(u8, flags, @min(1, flags.len), '\n') orelse flags.len, flags.len)]);
    const cache = files.env("RAISIN_CACHE") orelse try std.fmt.allocPrint(a, "{s}/.cache/raisin", .{files.env("HOME") orelse "."});
    return std.fmt.allocPrint(a, "{s}/{s}-{s}", .{ cache, what, try Tools.hash(a, all.items) });
}

fn keep(t: *Tools, temp: []const u8, dir: []const u8) ![]const u8 {
    try script(t, &.{ "clean", temp });
    files.rename(temp, dir) catch |e| if (!files.exists(dir)) return e; // (another build may have been first)
    return dir;
}

// Where those programs are, compiled.
fn kept(t: *Tools, what: []const u8, comptime all: []const System, base: []const u8) ![]const u8 {
    const a = t.a;
    var of: std.ArrayList(u8) = .empty;
    for (all) |s| try of.appendSlice(a, try t.compile(try std.fmt.allocPrint(a, "{s}/{s}", .{ t.root, s.file }), s.flags));
    const dir = try keptAt(t, what, of.items);
    if (files.exists(dir)) return dir;
    files.put(2, try std.fmt.allocPrint(a, "raisin: compiling the {s}'s own programs, once\n", .{if (std.mem.eql(u8, what, "journal")) "journal" else "server"}));
    const temp = try std.fmt.allocPrint(a, "{s}.{d}", .{ dir, std.c.getpid() });
    defer std.Io.Dir.cwd().deleteTree(files.io, temp) catch {};
    var units: [all.len]Unit = undefined;
    for (all, &units) |s, *u| u.* = .{ .name = s.name, .source = try t.translate(try std.fmt.allocPrint(a, "{s}/{s}", .{ t.root, s.file }), s.flags, s.name) };
    try compile(t, temp, base, &units);
    return keep(t, temp, dir);
}
