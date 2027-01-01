//! raisin: runs Raisin programs. The command line is command.zig's.
const std = @import("std");
const files = @import("files.zig");
const v8 = @import("v8.zig");
const engine = @import("engine_v8.zig");
const command = @import("command.zig");
const stay = @import("stay.zig");

pub fn main(init: std.process.Init) !void {
    files.io = init.io;
    files.environ = init.environ_map;
    const args = try init.minimal.args.toSlice(init.arena.allocator());
    if (@import("quick.zig").ask(init.arena.allocator(), args[1..])) |status| std.c._exit(@truncate(status));
    if (stay.ask(init.arena.allocator(), args[1..])) |status| std.c._exit(@truncate(status));
    v8.start(engine.STACK - (2 << 20), if (args.len > 1 and std.mem.eql(u8, args[1], stay.STAY)) stay.FLAGS else "");
    var status: i32 = 3;
    const t = try std.Thread.spawn(.{ .stack_size = engine.STACK + (2 << 20) }, inThread, .{ args[1..], &status });
    t.join();
    // (V8's own threads needn't end first)
    std.c._exit(@truncate(status));
}

fn inThread(args: []const [:0]const u8, status: *i32) void {
    status.* = command.run(args) catch |e| blk: {
        files.put(2, "raisin: ");
        files.put(2, files.why(e));
        files.put(2, "\n");
        break :blk 3;
    };
}
