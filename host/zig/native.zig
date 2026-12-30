//! "raisin build": a program as one file of native code (design/native.md).
//! compiler/native.ray translates it to Zig, native/build.sh compiles that, and
//! puts it together with the host, the collector and the journal's own programs,
//! which are only compiled when they changed.
const std = @import("std");
const files = @import("files.zig");
const Tools = @import("tools.zig").Tools;
const common = @import("native/common.zig");
const About = @import("about.zig").About;
const Site = @import("site.zig").Site;

const Unit = struct { name: []const u8, source: []const u8 }; // (native/common.zig)

/// Writes the program built from file, compiled with flags, to output.
/// error.Failed: t.why says why not.
/// options: the checker's. site: what a server is served from.
pub fn build(t: *Tools, file: []const u8, flags: []const []const u8, options: []const []const u8, site: ?Site, output: []const u8) !void {
    const a = t.a;
    const source = try t.translate(file, flags, "main");
    const dir = try std.fmt.allocPrint(a, "{s}.build{d}", .{ output, std.c.getpid() });
    defer if (files.env("RAISIN_KEEP") == null) std.Io.Dir.cwd().deleteTree(files.io, dir) catch {};
    // (only a program with reactive variables can have a journal)
    var more: std.ArrayList([]const u8) = .empty;
    const reactive = std.mem.indexOf(u8, source, "\"raisin_h_keep\"") != null;
    if (reactive) try more.append(a, try kept(t, "journal", &JOURNAL));
    if (site != null) try more.append(a, try kept(t, "serve", &SERVE));
    try compile(t, dir, &.{.{ .name = "main", .source = source }});
    try script(t, try std.mem.concat(a, []const u8, &.{ &.{ "program", dir, if (site != null) "serve" else "main" }, more.items }));
    const made = try std.fmt.allocPrint(a, "{s}/program", .{dir});
    if (reactive or site != null) {
        const about = About{ .file = file, .definitions = try t.definitions(file, options), .recursion = for (flags) |f| {
            if (std.mem.eql(u8, f, "--recursion")) break true;
        } else false, .site = site };
        try about.write(a, made);
    }
    try files.rename(made, output);
}

// Compiles units to objects in dir, which it makes.
fn compile(t: *Tools, dir: []const u8, units: []const Unit) !void {
    try std.Io.Dir.cwd().createDirPath(files.io, dir);
    const cpus = std.Thread.getCpuCount() catch 1;
    for (units) |u| {
        const count = if (if (std.mem.eql(u8, u.name, "main")) files.env("PARTS") else null) |n| try std.fmt.parseInt(usize, n, 10) else @min(32, @max(@min(cpus, u.source.len / 1_000_000 + 1), u.source.len / PART));
        for (0..count) |i| {
            const part = try std.fmt.allocPrint(t.a, "{s}/{s}-{d}", .{ dir, u.name, i });
            try std.Io.Dir.cwd().createDirPath(files.io, part);
            try files.write(try std.fmt.allocPrint(t.a, "{s}/prog.zig", .{part}), try partOf(t.a, u.source, i, count));
            try files.write(try std.fmt.allocPrint(t.a, "{s}/opt.zig", .{part}), try std.fmt.allocPrint(t.a, "pub const part = {d}; pub const count = {d}; pub const unit = \"{s}\"; pub const base = {d};\n", .{ i, count, u.name, common.baseOf(u.name) }));
        }
    }
    try script(t, &.{ "units", dir });
}

// Zig needs about 35 times a part's size in memory.
const PART = 12 << 20;

// The functions of a unit that part i of count has, as rt.zig's mine says, and only the types of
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

fn script(t: *Tools, args: []const []const u8) !void {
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

// Where those programs are, compiled. This takes most of a minute, so they are
// kept in $RAISIN_CACHE, by the hash of all that they are made of.
fn kept(t: *Tools, what: []const u8, comptime all: []const System) ![]const u8 {
    const a = t.a;
    var of: std.ArrayList(u8) = .empty;
    for (all) |s| try of.appendSlice(a, try t.compile(try std.fmt.allocPrint(a, "{s}/{s}", .{ t.root, s.file }), s.flags));
    for ([_][]const u8{ "lib/zig.ray", "compiler/native.ray", "host/zig/native/build.sh", "host/zig/native/rt.zig", "host/zig/native/common.zig", "host/zig/native/part.zig" }) |f|
        try of.appendSlice(a, try files.read(a, try std.fmt.allocPrint(a, "{s}/{s}", .{ t.root, f })));
    // (Zig compiles for the processor that it runs on, and a home may move to another machine)
    const cpu = files.read(a, "/proc/cpuinfo") catch "";
    const flags = cpu[std.mem.indexOf(u8, cpu, "\nflags") orelse cpu.len ..];
    try of.appendSlice(a, flags[0..@min(std.mem.indexOfScalarPos(u8, flags, @min(1, flags.len), '\n') orelse flags.len, flags.len)]);
    const cache = files.env("RAISIN_CACHE") orelse try std.fmt.allocPrint(a, "{s}/.cache/raisin", .{files.env("HOME") orelse "."});
    const dir = try std.fmt.allocPrint(a, "{s}/{s}-{s}", .{ cache, what, try Tools.hash(a, of.items) });
    if (files.exists(dir)) return dir;
    files.put(2, try std.fmt.allocPrint(a, "raisin: compiling the {s}'s own programs, once\n", .{if (all.len == 1) "server" else "journal"}));
    const temp = try std.fmt.allocPrint(a, "{s}.{d}", .{ dir, std.c.getpid() });
    defer std.Io.Dir.cwd().deleteTree(files.io, temp) catch {};
    var units: [all.len]Unit = undefined;
    for (all, &units) |s, *u| u.* = .{ .name = s.name, .source = try t.translate(try std.fmt.allocPrint(a, "{s}/{s}", .{ t.root, s.file }), s.flags, s.name) };
    try compile(t, temp, &units);
    try script(t, &.{ "clean", temp });
    files.rename(temp, dir) catch |e| if (!files.exists(dir)) return e; // (another build may have been first)
    return dir;
}
