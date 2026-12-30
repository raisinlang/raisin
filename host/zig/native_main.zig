//! A program built by "raisin build": its command line.
//!   PROGRAM [--changes] [--changes_of=NAMES] [--keys=K/N] [--journal=FILE [--savestate[=SECONDS]]]
//!           [--] [the program's arguments...]
//! The options are node host/run.mjs's.
const std = @import("std");
const files = @import("files.zig");
const plain = @import("plain.zig");
const journals = @import("journal.zig");
const engine = @import("engine_native.zig");
const Keepers = @import("system.zig").Keepers;

pub const native = true; // (for engine.zig)

const Allocator = std.mem.Allocator;
const eql = std.mem.eql;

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
    var p = plain.Plain{ .a = a, .options = .{} };
    var journal: ?[]const u8 = null;
    var save: ?u64 = null;
    var i: usize = 0;
    while (i < args.len) : (i += 1) {
        const x = args[i];
        if (p.options.take(x)) {} else if (plain.after(x, "--journal=")) |v| {
            journal = v;
        } else if (eql(u8, x, "--savestate")) {
            save = journals.SAVE_SECONDS;
        } else if (plain.after(x, "--savestate=")) |v| {
            save = std.fmt.parseInt(u64, v, 10) catch break;
        } else break;
    }
    if (i < args.len and eql(u8, args[i], "--")) i += 1;
    var own: std.ArrayList([]const u8) = .empty;
    for (args[i..]) |x| try own.append(a, x);
    const program = engine.module("main").?;
    const path = journal orelse return engine.Program.run(program, &p.client, own.items, "main", &.{});

    if (engine.module("journal") == null) {
        say("--journal is for programs with reactive variables, and this has none", .{});
        return 2;
    }
    if (files.exists(try std.fmt.allocPrint(a, "{s}.copies", .{path}))) {
        say("{s} is that of one of several copies of a server (raisinserve --join): a line more here would make it differ from the others'", .{path});
        return 1;
    }
    if (files.exists(try std.fmt.allocPrint(a, "{s}.releases", .{path}))) {
        say("{s} is kept with --releases, which a native program can't do yet", .{path});
        return 1;
    }
    var t = engine.Tools{ .a = a };
    const k = Keepers.start(&t) catch |e| {
        if (e != error.Failed) return e;
        files.put(2, t.why);
        return 1;
    };
    journals.finish(k.journal, a, path) catch |e| {
        say("can't use {s}: {s}", .{ path, if (e == error.Failed) k.journal.why else files.why(e) });
        return 1;
    };
    if (p.options.keys) |x| try own.append(a, try std.fmt.allocPrint(a, "{s}{s}", .{ journals.KEYS, x }));
    const r = try journals.Run.init(a, path, "", if (save != null) try files.read(a, "/proc/self/exe") else "", own.items);
    p.options.keys = r.keys;
    const j = try journals.Journal.init(k, r, null, save);
    p.journal = &j.link;
    const status = try engine.Program.run(program, &p.client, r.args, "main", &.{});
    j.close() catch |e| {
        say("journal {s}", .{if (e == error.Failed) j.r.why else files.why(e)});
        return 3;
    };
    return status;
}
