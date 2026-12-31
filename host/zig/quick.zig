//! "raisin build --quick": a trial (https://github.com/raisinlang/raisin/issues/358). It stays, and builds one program after
//! another to native code in a fraction of a second: the compiler stays loaded, and so does Zig's, which is given each
//! program as an edit of the last one (-fincremental) and patches the file it made. That needs Zig's own code generator and
//! linker, so the program's own code isn't optimized; the base, the host and the collector, which LLVM compiled, are linked in.
//!
//! Each line of standard input asks for one, as JSON: {"file": ..., "flags": [the compiler's options], "output": ...}.
//! Each is answered by a line: {"error": ...} or how many ms it took to {"check", "translate", "zig", "copy"}, and where Zig's file is
//! ("made"), which can be run itself, until the next is asked for, if no output is.
//! With "v8": true and no output, it is compiled and run by V8 here instead, to compare: {"check", "compile", "run", "out"}.
const std = @import("std");
const files = @import("files.zig");
const native = @import("native.zig");
const command = @import("command.zig");
const engine = @import("engine_v8.zig");
const Tools = @import("tools.zig").Tools;

const Ask = struct { file: []const u8, flags: []const []const u8 = &.{}, output: []const u8 = "", v8: bool = false, check: bool = true, forms: ?[]const u8 = null };

pub fn run(a: std.mem.Allocator) !i32 {
    var t = Tools{ .a = a, .root = try command.root(a), .engine = engine.Engine.init() };
    return serve(&t) catch |e| {
        if (e != error.Failed) return e;
        files.put(2, t.why);
        return 1;
    };
}

fn serve(t: *Tools) !i32 {
    const a = t.a;
    const with = try t.nativeCompiler();
    const objects = try kept(t);
    const dir = try std.fmt.allocPrint(a, "{s}/raisin-quick.{d}", .{ files.env("TMPDIR") orelse "/tmp", std.c.getpid() });
    try std.Io.Dir.cwd().createDirPath(files.io, dir);
    defer std.Io.Dir.cwd().deleteTree(files.io, dir) catch {};
    const prog = try std.fmt.allocPrint(a, "{s}/prog.zig", .{dir});
    var zig: ?Zig = null;
    defer if (zig) |*z| z.child.kill(files.io);
    var room: [1 << 16]u8 = undefined;
    var in = std.Io.File.stdin().readerStreaming(files.io, &room);
    while (try in.interface.takeDelimiter('\n')) |line| {
        const ask = try std.json.parseFromSliceLeaky(Ask, a, line, .{ .allocate = .alloc_always });
        const text = one(t, with, ask, prog, objects, dir, &zig) catch |e| try std.json.Stringify.valueAlloc(a, .{ .@"error" = if (e == error.Failed) t.why else files.why(e) }, .{});
        files.put(1, text);
        files.put(1, "\n");
    }
    return 0;
}

fn one(t: *Tools, with: *engine.Module, ask: Ask, prog: []const u8, objects: []const u8, dir: []const u8, zig: *?Zig) ![]const u8 {
    const a = t.a;
    var watch = Watch{ .at = files.now() };
    if (ask.check) {
        const said = try t.checkFile(ask.file, try std.mem.concat(a, []const u8, &.{ &.{"--reactive_only"}, try t.checkOptions(ask.flags, ask.forms) }));
        if (said.status != .fine) return t.failed("{s}", .{said.text});
    }
    const check = watch.ms();
    if (ask.v8) {
        const bytes = try t.makeWith(null, ask.file, ask.flags, "main");
        const compile = watch.ms();
        const out = try t.runHere(bytes);
        return std.json.Stringify.valueAlloc(a, .{ .check = check, .compile = compile, .run = watch.ms(), .out = out }, .{});
    }
    const source = try t.makeWith(with, ask.file, ask.flags, "main.quick");
    try files.write(prog, source);
    const translate = watch.ms();
    if (zig.* == null) zig.* = try .start(t, prog, objects, dir);
    if (try zig.*.?.update(a)) |errors| return t.failed("{s}", .{errors});
    const zigs = watch.ms();
    if (ask.output.len > 0) try std.Io.Dir.cwd().copyFile(zig.*.?.made, std.Io.Dir.cwd(), ask.output, files.io, .{});
    return std.json.Stringify.valueAlloc(a, .{ .check = check, .translate = translate, .zig = zigs, .copy = watch.ms(), .made = zig.*.?.made }, .{});
}

const Watch = struct {
    at: i64,
    fn ms(w: *Watch) f64 {
        const before = w.at;
        w.at = files.now();
        return @round(@as(f64, @floatFromInt(w.at - before)) / 1e4) / 100;
    }
};

// The names of what each program is linked with, a line each.
fn kept(t: *Tools) ![]const u8 {
    const a = t.a;
    const base = try native.keptBase(t);
    const names = try t.makeWith(try t.nativeCompiler(), try std.fmt.allocPrint(a, "{s}/lib/base.ray", .{t.root}), &.{}, "base.quick");
    var of: std.ArrayList(u8) = .empty;
    try of.appendSlice(a, names);
    try of.appendSlice(a, base);
    for ([_][]const u8{ "objects.zig", "start.s", "stop.s" }) |f| try of.appendSlice(a, try files.read(a, try std.fmt.allocPrint(a, "{s}/host/zig/native/quick/{s}", .{ t.root, f })));
    const dir = try native.keptAt(t, "quick", of.items);
    try std.Io.Dir.cwd().createDirPath(files.io, dir);
    try files.write(try std.fmt.allocPrint(a, "{s}/names.zig", .{dir}), names);
    try native.script(t, &.{ "quick", dir, "main", base });
    return files.read(a, try std.fmt.allocPrint(a, "{s}/objects", .{dir}));
}

/// Zig's compiler, which stays (what it is told and says: lib/std/zig/Server.zig of its own).
const Zig = struct {
    child: std.process.Child,
    made: []const u8 = "",

    fn start(t: *Tools, prog: []const u8, objects: []const u8, dir: []const u8) !Zig {
        const a = t.a;
        var argv: std.ArrayList([]const u8) = .empty;
        if (files.env("ZIG")) |z| try argv.append(a, z) else try argv.appendSlice(a, &.{ "python3", "-m", "ziglang" });
        try argv.appendSlice(a, &.{ "build-exe", "-OReleaseFast", "-fstrip", "-fno-llvm", "-fno-lld", "-fincremental", "-fno-omit-frame-pointer", "-lc", "--listen=-", "--name", "program", "--cache-dir", try std.fmt.allocPrint(a, "{s}/cache", .{dir}) });
        var each = std.mem.tokenizeScalar(u8, objects, '\n');
        while (each.next()) |o| try argv.append(a, o);
        try argv.appendSlice(a, &.{
            "--dep",                                                                           "rt",
            "--dep",                                                                           "prog",
            try std.fmt.allocPrint(a, "-Mroot={s}/host/zig/native/quick/unit.zig", .{t.root}), try std.fmt.allocPrint(a, "-Mrt={s}/host/zig/native/rt_quick.zig", .{t.root}),
            "--dep",                                                                           "rt",
            try std.fmt.allocPrint(a, "-Mprog={s}", .{prog}),
        });
        return .{
            .child = try std.process.spawn(files.io, .{ .argv = argv.items, .stdin = .pipe, .stdout = .pipe }),
            .made = try std.fmt.allocPrint(a, "{s}/cache", .{dir}),
        };
    }

    // What is wrong with the program, or null: it is at z.made.
    fn update(z: *Zig, a: std.mem.Allocator) !?[]const u8 {
        try z.child.stdin.?.writeStreamingAll(files.io, &std.mem.toBytes([2]u32{ 1, 0 }));
        while (true) {
            var head: [2]u32 = undefined;
            try z.read(std.mem.asBytes(&head));
            const body = try a.alloc(u8, head[1]);
            try z.read(body);
            if (head[0] != 1) continue;
            const extra = std.mem.readInt(u32, body[0..4], .little);
            if (extra > 0) return try std.mem.replaceOwned(u8, a, body[8 + 4 * @as(usize, extra) ..], "\x00", "\n");
            if (std.mem.endsWith(u8, z.made, "/cache")) z.made = try std.fmt.allocPrint(a, "{s}/o/{s}/program", .{ z.made, (try files.list(a, try std.fmt.allocPrint(a, "{s}/o", .{z.made})))[0].name });
            return null; // (an empty list of errors)
        }
    }

    fn read(z: *Zig, to: []u8) !void {
        var n: usize = 0;
        while (n < to.len) {
            const got = try std.posix.read(z.child.stdout.?.handle, to[n..]);
            if (got == 0) return error.EndOfStream;
            n += got;
        }
    }
};
