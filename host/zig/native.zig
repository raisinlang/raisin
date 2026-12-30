//! "raisin build": a program as one file of native code (design/native.md).
//! compiler/native.ray translates it to Zig, native/build.sh compiles that, and
//! puts it together with the host, the collector and the journal's own programs,
//! which are only compiled when they changed.
const std = @import("std");
const files = @import("files.zig");
const Tools = @import("tools.zig").Tools;
const About = @import("about.zig").About;

const Unit = struct { name: []const u8, source: []const u8 }; // (native/common.zig)

/// Writes the program built from file, compiled with flags, to output.
/// error.Failed: t.why says why not.
/// options: the checker's.
pub fn build(t: *Tools, file: []const u8, flags: []const []const u8, options: []const []const u8, output: []const u8) !void {
    const a = t.a;
    const source = try t.translate(file, flags, "main");
    const dir = try std.fmt.allocPrint(a, "{s}.build{d}", .{ output, std.c.getpid() });
    defer if (files.env("RAISIN_KEEP") == null) std.Io.Dir.cwd().deleteTree(files.io, dir) catch {};
    // (only a program with reactive variables can have a journal)
    const journal = if (std.mem.indexOf(u8, source, "\"raisin_h_keep\"") != null) try ofJournal(t) else "";
    try compile(t, dir, &.{.{ .name = "main", .source = source }});
    try script(t, &.{ "program", dir, journal });
    const made = try std.fmt.allocPrint(a, "{s}/program", .{dir});
    if (journal.len > 0) {
        const about = About{ .file = file, .definitions = try t.definitions(file, options), .recursion = for (flags) |f| {
            if (std.mem.eql(u8, f, "--recursion")) break true;
        } else false };
        try about.write(a, made);
    }
    try files.rename(made, output);
}

// Compiles units to objects in dir, which it makes.
fn compile(t: *Tools, dir: []const u8, units: []const Unit) !void {
    try std.Io.Dir.cwd().createDirPath(files.io, dir);
    for (units) |u| try files.write(try std.fmt.allocPrint(t.a, "{s}/{s}.zig", .{ dir, u.name }), u.source);
    try script(t, &.{ "units", dir });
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

// Where the journal's programs are, compiled. This takes most of a minute, so they are
// kept in $RAISIN_CACHE, by the hash of all that they are made of.
fn ofJournal(t: *Tools) ![]const u8 {
    const a = t.a;
    var of: std.ArrayList(u8) = .empty;
    for (JOURNAL) |s| try of.appendSlice(a, try t.compile(try std.fmt.allocPrint(a, "{s}/{s}", .{ t.root, s.file }), s.flags));
    for ([_][]const u8{ "lib/zig.ray", "compiler/native.ray", "host/zig/native/build.sh", "host/zig/native/rt.zig", "host/zig/native/common.zig", "host/zig/native/part.zig" }) |f|
        try of.appendSlice(a, try files.read(a, try std.fmt.allocPrint(a, "{s}/{s}", .{ t.root, f })));
    const cache = files.env("RAISIN_CACHE") orelse try std.fmt.allocPrint(a, "{s}/.cache/raisin", .{files.env("HOME") orelse "."});
    const dir = try std.fmt.allocPrint(a, "{s}/journal-{s}", .{ cache, try Tools.hash(a, of.items) });
    if (files.exists(dir)) return dir;
    files.put(2, "raisin: compiling the journal's own programs, once\n");
    const temp = try std.fmt.allocPrint(a, "{s}.{d}", .{ dir, std.c.getpid() });
    defer std.Io.Dir.cwd().deleteTree(files.io, temp) catch {};
    var units: [JOURNAL.len]Unit = undefined;
    for (JOURNAL, &units) |s, *u| u.* = .{ .name = s.name, .source = try t.translate(try std.fmt.allocPrint(a, "{s}/{s}", .{ t.root, s.file }), s.flags, s.name) };
    try compile(t, temp, &units);
    for (JOURNAL) |s| files.remove(try std.fmt.allocPrint(a, "{s}/{s}.zig", .{ temp, s.name }));
    files.rename(temp, dir) catch |e| if (!files.exists(dir)) return e; // (another build may have been first)
    return dir;
}
