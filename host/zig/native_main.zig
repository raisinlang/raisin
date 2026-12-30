//! A program built by "raisin build": its command line.
//!   PROGRAM [--changes] [--changes_of=NAMES] [--keys=K/N] [--] [the program's arguments...]
const std = @import("std");
const files = @import("files.zig");
const plain = @import("plain.zig");
const engine = @import("engine_native.zig");

/// For the translated program.
pub const imports = engine.imports;

/// Called by native/start.zig.
export fn raisin_main(init: *const std.process.Init) void {
    main(init) catch |e| {
        files.put(2, "raisin: ");
        files.put(2, files.why(e));
        files.put(2, "\n");
        std.c._exit(3);
    };
}

fn main(init: *const std.process.Init) !void {
    files.io = init.io;
    files.environ = init.environ_map;
    const args = try init.minimal.args.toSlice(init.arena.allocator());
    var status: i32 = 3;
    const t = try std.Thread.spawn(.{ .stack_size = engine.STACK }, inThread, .{ args[1..], &status });
    t.join();
    std.c._exit(@truncate(status)); // (the collector's own threads needn't end first)
}

fn inThread(args: []const [:0]const u8, status: *i32) void {
    status.* = run(args) catch |e| blk: {
        files.put(2, "raisin: ");
        files.put(2, files.why(e));
        files.put(2, "\n");
        break :blk 3;
    };
}

fn run(args: []const [:0]const u8) !i32 {
    const a = std.heap.c_allocator;
    var p = plain.Plain{ .a = a, .options = .{} };
    var i: usize = 0;
    while (i < args.len and p.options.take(args[i])) i += 1;
    if (i < args.len and std.mem.eql(u8, args[i], "--")) i += 1;
    var own: std.ArrayList([]const u8) = .empty;
    for (args[i..]) |x| try own.append(a, x);
    return engine.Program.run(&p.client, own.items);
}
