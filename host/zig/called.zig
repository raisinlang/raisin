//! `raisin --%call DIR`, for tests: one of raisin's own programs, DIR/main.ray
//! (system/host.ray), on the real disk. Each line of standard input is a call,
//! {"fn": its name, "args": [...]}, and each printed one its answer, as JSON,
//! or "failed".
const std = @import("std");
const files = @import("files.zig");
const disk = @import("disk.zig");
const Raisin = @import("system.zig").Raisin;
const Tools = @import("engine.zig").Tools;
const engine = @import("engine.zig").own;

pub const CALL = "--%call";

pub fn run(a: std.mem.Allocator, dir: []const u8) !i32 {
    var t = Tools{ .a = a, .root = try @import("command.zig").root(a), .engine = engine.Engine.init() };
    var d = disk.Disk{};
    const r = Raisin.start(&t, dir, &d) catch |e| {
        files.put(2, if (e == error.Failed) t.why else files.why(e));
        return 1;
    };
    var buffer: [65536]u8 = undefined;
    var in = std.Io.File.stdin().reader(files.io, &buffer);
    while (try in.interface.takeDelimiter('\n')) |l| {
        const c = try std.json.parseFromSliceLeaky(struct { @"fn": []const u8, args: std.json.Value }, a, l, .{});
        files.put(1, r.call(c.@"fn", c.args) catch "failed");
        files.put(1, "\n");
    }
    return 0;
}
