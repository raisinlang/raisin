//! "raisin build": a program as one file of native code (design/native.md).
//! compiler/native.ray translates it to Zig, native/build.sh compiles that
//! with the host and the collector.
const std = @import("std");
const files = @import("files.zig");
const Tools = @import("tools.zig").Tools;

/// Writes the program built from file, compiled with flags, to output.
/// error.Failed: t.why says why not.
pub fn build(t: *Tools, file: []const u8, flags: []const []const u8, output: []const u8) !void {
    const a = t.a;
    const source = try t.translate(file, flags);
    const dir = try std.fmt.allocPrint(a, "{s}.build{d}", .{ output, std.c.getpid() });
    const cwd = std.Io.Dir.cwd();
    try cwd.createDirPath(files.io, dir);
    defer if (files.env("RAISIN_KEEP") == null) cwd.deleteTree(files.io, dir) catch {};
    try files.write(try std.fmt.allocPrint(a, "{s}/prog.zig", .{dir}), source);
    var child = try std.process.spawn(files.io, .{
        .argv = &.{ "sh", try std.fmt.allocPrint(a, "{s}/host/zig/native/build.sh", .{t.root}), dir },
        .stdin = .ignore,
    });
    const end = try child.wait(files.io);
    if (end != .exited or end.exited != 0) return t.failed("raisin: building {s} failed", .{file});
    try files.rename(try std.fmt.allocPrint(a, "{s}/program", .{dir}), output);
}
