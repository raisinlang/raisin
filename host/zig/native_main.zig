//! A program built by "raisin build". Its command line is command.zig's.
const std = @import("std");
const files = @import("files.zig");
const plain = @import("plain.zig");
const far = @import("far.zig");
const journals = @import("journal.zig");
const engine = @import("engine_native.zig");
const Apart = @import("apart.zig").Apart;

pub const native = true; // (for engine.zig)
/// A server's first argument, where it is to do what another program does.
pub const COMMAND = "--%command";

pub const std_options: @import("std").Options = .{ .signal_stack_size = null }; // (engine_native.zig has its own)

// Where the program starts: not in Zig's own start, which would be compiled when a
// program is built, apart from this. (Zig's errors have other numbers in each compilation, so
// none may go from one to another, as those of an Io made there would.)
comptime {
    @export(&main, .{ .name = "main" });
}

fn main(argc: c_int, argv: [*]const [*:0]const u8, envp: [*:null]const ?[*:0]const u8) callconv(.c) c_int {
    begin(argv[0..@intCast(argc)], .{ .block = .{ .slice = std.mem.span(envp) } }) catch |e| say("{s}", .{files.why(e)});
    return 3;
}

fn begin(argv: []const [*:0]const u8, environ: std.process.Environ) !void {
    const gpa = std.heap.c_allocator;
    var threaded: std.Io.Threaded = .init(gpa, .{ .environ = environ });
    files.io = threaded.io();
    files.environ = &try environ.createMap(gpa);
    const args = try gpa.alloc([:0]const u8, argv.len);
    for (args, argv) |*to, x| to.* = std.mem.span(x);
    var status: i32 = 3;
    const t = try std.Thread.spawn(.{ .stack_size = engine.STACK }, inThread, .{ args[1..], &status });
    t.join();
    std.c._exit(@truncate(status)); // (the collector's own threads needn't end first)
}

fn inThread(args: []const [:0]const u8, status: *i32) void {
    status.* = run(args) catch |e| blk: {
        say("{s}", .{files.why(e)});
        break :blk 3;
    };
}

fn say(comptime f: []const u8, args: anytype) void {
    files.put(2, std.fmt.allocPrint(std.heap.c_allocator, "raisin: " ++ f ++ "\n", args) catch "raisin: no memory\n");
}

fn run(args: []const [:0]const u8) !i32 {
    const a = std.heap.c_allocator;
    try engine.start();
    if (args.len > 0) if (plain.after(args[0], journals.MAKE)) |what| return journals.make(a, what, args[1..]);
    if (args.len > 0 and std.mem.eql(u8, args[0], Apart.APART)) return Apart.serve(a, engine.module("main").?);
    if (args.len > 0) if (plain.after(args[0], far.PROGRAM)) |what| return far.serve(a, what);
    const serves = @hasDecl(@import("root"), "serves");
    if (serves and (args.len == 0 or !std.mem.eql(u8, args[0], COMMAND))) return @import("serve.zig").run(a, args);
    return @import("command.zig").run(if (serves) args[1..] else args);
}
