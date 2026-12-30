//! `raisin check`: the types of Starlark programs (EXTENSIONS.md, "Static types").
//!
//! For each program: infers its types, checking them against the annotations in
//! FILE.ray_t if that is there, and writes the inferred types to FILE.ray_it
//! (--print: to standard output instead). Type errors go to standard error, as
//! "file:line:col: error: message" with the source line; nothing is written
//! then. Warnings go with them, or, without errors, to standard output (and, as
//! comments, into the types).
//!
//!     --types-too         with type errors, the types inferred are printed too, after them
//!     --starlarkcompat    as the compiler's option: without contagious None
//!     --host=serve        for serve/main.ray's own programs, which have test_catch
//!     --descriptor_set=F  what the proto module's values are typed from
//!     --forms=DIR         the templates that the program is served with: what their
//!                         forms post is typed from the forms' fields
//!     --mode=releasable|safe  also: can the program be released after the one that
//!                         FILE.release says (EXTENSIONS.md, "Checking a release")?
//!     --write_release     write FILE.release: the program as it is now is released
//!
//! The exit status: 0 no errors, 1 type errors (or a syntax error), 2 usage, 3
//! an error of the checker itself. That is typecheck/main.ray.
const std = @import("std");
const files = @import("files.zig");
const command = @import("command.zig");
const Keepers = @import("system.zig").Keepers;

const Allocator = std.mem.Allocator;
const eql = std.mem.eql;
const starts = std.mem.startsWith;

const USAGE = "usage: raisin check [--print] [--types-too] [--starlarkcompat] [--host=serve] [--descriptor_set=FILE] [--forms=DIR] [--mode=releasable|safe] [--write_release] <file.ray>...\n";

fn say(a: Allocator, comptime f: []const u8, args: anytype) !void {
    files.put(2, try std.fmt.allocPrint(a, "raisin: " ++ f ++ "\n", args));
}

fn quiet(_: []const u8) void {}

pub fn run(a: Allocator, args: []const [:0]const u8) !i32 {
    var shared = try command.Shared.init(a);
    const t = &shared.tools;
    var mode: ?[]const u8 = null;
    var releases = false;
    var options: std.ArrayList([]const u8) = .empty;
    var own: std.ArrayList([]const u8) = .empty; // (those that what a release is depends on)
    var programs: std.ArrayList([]const u8) = .empty;
    for (args) |x| {
        if (!starts(u8, x, "--")) {
            try programs.append(a, x);
        } else if (eql(u8, x, "--mode=releasable") or eql(u8, x, "--mode=safe")) {
            mode = x["--mode=".len..];
        } else if (eql(u8, x, "--write_release")) {
            releases = true;
        } else if (starts(u8, x, "--forms=")) {
            const dir = x["--forms=".len..];
            const all = t.formOptions(dir) catch |e| {
                try say(a, "{s}: {s}", .{ dir, files.why(e) });
                return 2;
            };
            try options.appendSlice(a, all);
            try own.appendSlice(a, all);
        } else if (starts(u8, x, "--descriptor_set=") or eql(u8, x, "--starlarkcompat")) {
            try options.append(a, x);
            try own.append(a, x);
        } else if (eql(u8, x, "--print") or eql(u8, x, "--types-too") or starts(u8, x, "--host=")) {
            try options.append(a, x);
        } else {
            files.put(2, USAGE);
            return 2;
        }
    }
    if (programs.items.len == 0) {
        files.put(2, USAGE);
        return 2;
    }
    var status: i32 = 0;
    for (programs.items) |file| {
        if (!files.exists(file)) {
            try say(a, "no such file: {s}", .{file});
            status = @max(status, 2);
            continue;
        }
        const res = t.checkFile(file, options.items) catch |e| {
            if (e != error.Failed) return e;
            files.put(2, t.why);
            return 3;
        };
        files.put(if (res.status == .fine) 1 else 2, res.text);
        status = @max(status, @as(i32, switch (res.status) {
            .fine => 0,
            .errors => 1,
            .failed => 3,
        }));
        if (res.status != .fine or mode == null and !releases) continue;
        if (shared.keepers == null) shared.keepers = Keepers.start(t) catch |e| {
            if (e != error.Failed) return e;
            files.put(2, t.why);
            return 3;
        };
        const k = shared.keepers.?;
        release(k, a, file, own.items, mode, releases, &status) catch |e| {
            if (e != error.Failed) return e;
            const why = k.why;
            const path = k.ask([]const u8, a, "release_file", .{file}) catch file;
            try say(a, "{s}: {s}", .{ path, why });
            status = 3;
        };
    }
    return status;
}

// Can it be released after the last one, and it is, if asked to.
fn release(k: *Keepers, a: Allocator, file: []const u8, own: []const []const u8, mode: ?[]const u8, releases: bool, status: *i32) !void {
    if (mode) |m| {
        const found = try k.askRelease(struct { errors: ?[]const u8 = null, warnings: []const u8 = "" }, a, quiet, "check_release", .{ file, own, m, @as([]const []const u8, &.{}) });
        if (found.errors) |e| if (e.len > 0) {
            files.put(2, found.warnings);
            files.put(2, e);
            status.* = @max(status.*, 1);
            return;
        };
        files.put(1, found.warnings);
    }
    if (releases) _ = try k.askRelease(std.json.Value, a, quiet, "write_release_of", .{ file, own });
}
