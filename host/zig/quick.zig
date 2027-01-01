//! "raisin build --quick" (https://github.com/raisinlang/raisin/issues/358): it stays, and builds one program after
//! another to native code in a fraction of a second: the compiler stays loaded, and so does Zig's, which is given each
//! program as an edit of the last one (-fincremental) and patches the file it made. That needs Zig's own code generator and
//! linker, so the program's own code isn't optimized; the base, the host, the collector and raisin's own programs (the
//! journal's, a server's), which LLVM compiled, are linked in. A Zig that stays is kept for each kind of program: plain, with a
//! journal, a server.
//!
//! Each line of standard input asks for one, as JSON, and is answered by a line:
//! - {"args": [...]}: what `raisin ARGS...` does, `raisin build [--serve] ... -o PROGRAM` say, and what it printed:
//!   {"status", "out", "err"}. It is checked and built as by `raisin build`, with what it says of itself (about.zig).
//! - {"file": ..., "flags": [the compiler's options], "output": ...}: only compiled, against the base: {"error": ...} or how
//!   many ms it took to {"check", "translate", "zig", "copy"}, and where Zig's file is ("made"), which can be run itself, until the
//!   next is asked for, if no output is.
//!   With "v8": true and no output, it is compiled and run by V8 here instead, to compare: {"check", "compile", "run", "out"}.
//!   With "fresh": true, by a Zig started anew, which has nothing from before, to compare with an edit's (tests/quick.mjs --fresh).
//!
//! With a SOCKET, it builds for whoever asks there instead (ask), one after another: `raisin build`, with RAISIN_QUICK=SOCKET.
//! With RAISIN_ZIG_TIMES in its environment, it says on standard error what each program took Zig's compiler, by its own account.
const std = @import("std");
const files = @import("files.zig");
const native = @import("native.zig");
const command = @import("command.zig");
const engine = @import("engine_v8.zig");
const stay = @import("stay.zig");
const Tools = @import("tools.zig").Tools;

const c = std.c;

const Ask = struct { file: []const u8 = "", args: ?[]const []const u8 = null, flags: []const []const u8 = &.{}, output: []const u8 = "", v8: bool = false, check: bool = true, forms: ?[]const u8 = null, fresh: bool = false };

/// `raisin build --quick [SOCKET]`
pub fn run(a: std.mem.Allocator, args: []const [:0]const u8) !i32 {
    if (args.len > 1 or args.len == 1 and !stay.able) {
        files.put(2, "usage: raisin build --quick [SOCKET] (with a socket, for Linux)\n");
        return 2;
    }
    var t = Tools{ .a = a, .root = try command.root(a), .engine = engine.Engine.init() };
    return serve(&t, if (args.len == 1) args[0] else null) catch |e| {
        if (e != error.Failed) return e;
        files.put(2, t.why);
        return 1;
    };
}

/// With RAISIN_QUICK=SOCKET, `raisin build` is done by the one that stays there, if it can be reached, without a word of it, as
/// RAISIN_STAY has commands done (stay.zig, whose asking this is): the exit status, or null: do it here.
pub fn ask(a: std.mem.Allocator, args: []const [:0]const u8) ?i32 {
    if (!stay.able or args.len < 2 or !std.mem.eql(u8, args[0], "build") or std.mem.eql(u8, args[1], "--quick")) return null;
    return stay.askAt(a, files.env("RAISIN_QUICK") orelse return null, args);
}

fn serve(t: *Tools, socket: ?[]const u8) anyerror!i32 {
    const a = t.a;
    const dir = try std.fmt.allocPrint(a, "{s}/raisin-quick.{d}", .{ files.env("TMPDIR") orelse "/tmp", std.c.getpid() });
    try std.Io.Dir.cwd().createDirPath(files.io, dir);
    defer std.Io.Dir.cwd().deleteTree(files.io, dir) catch {};
    var q = Quick{ .a = a, .with = try t.nativeCompiler(), .dir = dir, .base = try native.keptBase(t), .warm = t };
    defer for (q.zigs.items) |z| z.child.kill(files.io);
    native.quick = &q;
    command.warm = t;
    if (socket) |path| {
        // (warm, so that what each build loads of the compiler and the checker is what is loaded here, and quick)
        _ = try stay.Warm.init(t, .no);
        return q.listen(path);
    }
    var room: [1 << 16]u8 = undefined;
    var in = std.Io.File.stdin().readerStreaming(files.io, &room);
    while (try in.interface.takeDelimiter('\n')) |line| {
        const asked = try std.json.parseFromSliceLeaky(Ask, a, line, .{ .allocate = .alloc_always });
        const text = if (asked.args) |args| try q.printed(args) else q.one(t, asked) catch |e| try std.json.Stringify.valueAlloc(a, .{ .@"error" = if (e == error.Failed) t.why else files.why(e) }, .{});
        files.put(1, text);
        files.put(1, "\n");
    }
    return 0;
}

pub const Quick = struct {
    a: std.mem.Allocator, // for as long as it stays
    with: *engine.Module, // the translator
    dir: []const u8, // its own, for as long as it stays
    base: []const u8, // native.keptBase
    zigs: std.ArrayList(*Zig) = .empty,
    warm: ?*Tools = null, // what each build's tools are a copy of (command.warm)

    /// The program in file, as Zig for the Zig that stays (lib/zig.ray's _quick_source).
    pub fn translate(q: *Quick, t: *Tools, file: []const u8, flags: []const []const u8) ![]const u8 {
        return t.makeWith(q.with, file, flags, "main.quick");
    }

    /// source, built with the host of that kind (main, or serve) and the units in those directories (native.zig's kept), to made.
    pub fn link(q: *Quick, t: *Tools, source: []const u8, kind: []const u8, units: []const []const u8, made: []const u8) !void {
        const z = try q.zigFor(t, kind, units);
        if (try z.update(t.a, source)) |errors| return t.failed("{s}", .{errors});
        try std.Io.Dir.cwd().copyFile(z.made, std.Io.Dir.cwd(), made, files.io, .{});
    }

    // The one that builds programs of that kind, which it starts if there is none.
    fn zigFor(q: *Quick, t: *Tools, kind: []const u8, units: []const []const u8) !*Zig {
        const a = q.a;
        var key: std.ArrayList(u8) = .empty;
        try key.appendSlice(a, kind);
        for (units) |u| try key.print(a, "\n{s}", .{u});
        for (q.zigs.items) |z| if (std.mem.eql(u8, z.key, key.items)) return z;
        var objects: std.ArrayList([]const u8) = .empty;
        var each = std.mem.tokenizeScalar(u8, try kept(t, q.base, kind), '\n');
        while (each.next()) |o| try objects.append(a, try a.dupe(u8, o));
        // (between the names that start and stop their sections: native/quick/start.s and stop.s)
        const stop = objects.pop().?;
        for (units) |u| for (try files.list(a, u)) |f| if (std.mem.endsWith(u8, f.name, ".o")) try objects.append(a, try std.fmt.allocPrint(a, "{s}/{s}", .{ u, f.name }));
        try objects.append(a, stop);
        if (std.mem.eql(u8, kind, "serve")) try objects.append(a, try a.dupe(u8, try nghttp2(t)));
        const own = try std.fmt.allocPrint(a, "{s}/{d}", .{ q.dir, q.zigs.items.len });
        try std.Io.Dir.cwd().createDirPath(files.io, own);
        const z = try a.create(Zig);
        z.* = try .start(a, t.root, key.items, objects.items, own);
        try q.zigs.append(a, z);
        return z;
    }

    // Builds for whoever asks at path (ask), one after another, for as long as who started it runs.
    fn listen(q: *Quick, path: []const u8) !i32 {
        const a = q.a;
        const fd = try stay.listen(path);
        defer files.remove(path);
        const own = try std.process.executablePathAlloc(files.io, a);
        const was = files.Stamp.of(own);
        const parent = c.getppid();
        while (true) {
            files.waitFor(fd, std.posix.POLL.IN, 1000);
            if (c.getppid() != parent) return 0;
            const from = c.accept(fd, null, null);
            if (from < 0) continue;
            defer _ = c.close(from);
            // (raisin itself has changed: whoever asks does it itself)
            if (files.Stamp.of(own).ms == null or files.Stamp.of(own).ms.? != was.ms.?) continue;
            q.answer(own, from) catch {};
        }
    }

    // What the one at from asks (stay.zig's request), in its directory, and with its standard output and error.
    fn answer(q: *Quick, own: []const u8, from: c.fd_t) !void {
        var arena: std.heap.ArenaAllocator = .init(std.heap.c_allocator);
        defer arena.deinit();
        const x = arena.allocator();
        var n: usize = 0;
        var v = [1]std.posix.iovec{.{ .base = @ptrCast(&n), .len = @sizeOf(usize) }};
        var control: stay.Control = .{ .fds = @splat(-1) };
        var m = c.msghdr{ .name = null, .namelen = 0, .iov = &v, .iovlen = 1, .control = &control, .controllen = @sizeOf(stay.Control), .flags = 0 };
        const got = c.recvmsg(from, &m, 0);
        defer for (control.fds) |fd| if (fd >= 0) {
            _ = c.close(fd);
        };
        if (got != @sizeOf(usize) or m.controllen < stay.Control.size(3) or n > 1 << 24) return error.Closed;
        const text = try x.alloc(u8, n);
        if (n == 0 or !stay.whole(from, text) or text[n - 1] != 0) return error.Closed;
        var each = std.mem.splitScalar(u8, text[0 .. n - 1], 0);
        if (!std.mem.eql(u8, each.next().?, own)) return error.Another; // (built elsewhere: not answered)
        const dir = each.next() orelse return error.Closed;
        const args = try x.alloc([]const u8, try std.fmt.parseInt(usize, each.next() orelse return error.Closed, 10));
        for (args) |*y| y.* = each.next() orelse return error.Closed;
        const here = try x.dupeSentinel(u8, try std.process.currentPathAlloc(files.io, x), 0);
        if (c.chdir(@ptrCast(dir.ptr)) != 0) return error.FileNotFound;
        defer _ = c.chdir(here);
        const taken = [1]u8{stay.TAKEN};
        if (c.send(from, &taken, 1, c.MSG.NOSIGNAL) != 1) return error.Closed;
        const status = try q.runs(args, control.fds[1..3].*);
        _ = c.send(from, &[1]u8{@truncate(@as(c_uint, @bitCast(status)))}, 1, c.MSG.NOSIGNAL);
    }

    // What `raisin ARGS...` does, and what it printed.
    fn printed(q: *Quick, args: []const []const u8) anyerror![]const u8 {
        var arena: std.heap.ArenaAllocator = .init(std.heap.c_allocator);
        defer arena.deinit();
        const x = arena.allocator();
        const paths = [2][:0]const u8{ try std.fmt.allocPrintSentinel(x, "{s}/out", .{q.dir}, 0), try std.fmt.allocPrintSentinel(x, "{s}/err", .{q.dir}, 0) };
        var to: [2]c.fd_t = undefined;
        for (paths, &to) |path, *fd| {
            fd.* = c.open(path, .{ .ACCMODE = .WRONLY, .CREAT = true, .TRUNC = true }, @as(c.mode_t, 0o600));
            if (fd.* < 0) return error.Unexpected;
        }
        defer for (to) |fd| {
            _ = c.close(fd);
        };
        const status = try q.runs(args, to);
        return std.json.Stringify.valueAlloc(q.a, .{ .status = status, .out = try files.read(x, paths[0]), .err = try files.read(x, paths[1]) }, .{});
    }

    // What `raisin ARGS...` does, its standard output and error those: its exit status.
    fn runs(q: *Quick, args: []const []const u8, to: [2]c.fd_t) anyerror!i32 {
        var arena: std.heap.ArenaAllocator = .init(std.heap.c_allocator);
        defer arena.deinit();
        const x = arena.allocator();
        var argv: std.ArrayList([:0]const u8) = .empty;
        for (args) |y| try argv.append(x, try x.dupeSentinel(u8, y, 0));
        const saved = [2]c.fd_t{ c.dup(1), c.dup(2) };
        defer for (saved, 1..) |fd, i| {
            _ = c.dup2(fd, @intCast(i));
            _ = c.close(fd);
        };
        for (to, 1..) |fd, i| _ = c.dup2(fd, @intCast(i));
        // (what V8 still has of it is given back too)
        defer q.warm.?.engine.tidies();
        return command.runWith(x, argv.items) catch |e| {
            files.put(2, try std.fmt.allocPrint(x, "raisin: {s}\n", .{files.why(e)}));
            return 3;
        };
    }

    fn one(q: *Quick, t: *Tools, asked: Ask) ![]const u8 {
        const a = t.a;
        var watch = Watch{ .at = files.now() };
        if (asked.check) {
            const said = try t.checkFile(asked.file, try std.mem.concat(a, []const u8, &.{ &.{"--reactive_only"}, try t.checkOptions(asked.flags, asked.forms) }));
            if (said.status != .fine) return t.failed("{s}", .{said.text});
        }
        const check = watch.ms();
        if (asked.v8) {
            const bytes = try t.makeWith(null, asked.file, asked.flags, "main");
            const compile = watch.ms();
            const out = try t.runHere(bytes);
            return std.json.Stringify.valueAlloc(a, .{ .check = check, .compile = compile, .run = watch.ms(), .out = out }, .{});
        }
        const source = try q.translate(t, asked.file, asked.flags);
        const translated = watch.ms();
        const z = try q.zigFor(t, "main", &.{});
        if (asked.fresh) try z.again();
        if (try z.update(a, source)) |errors| return t.failed("{s}", .{errors});
        const zigs = watch.ms();
        if (asked.output.len > 0) try std.Io.Dir.cwd().copyFile(z.made, std.Io.Dir.cwd(), asked.output, files.io, .{});
        return std.json.Stringify.valueAlloc(a, .{ .check = check, .translate = translated, .zig = zigs, .copy = watch.ms(), .made = z.made }, .{});
    }
};

const Watch = struct {
    at: i64,
    fn ms(w: *Watch) f64 {
        const before = w.at;
        w.at = files.now();
        return @round(@as(f64, @floatFromInt(w.at - before)) / 1e4) / 100;
    }
};

// The names of what each program with that kind of host (main, serve) is linked with, a line each, but for raisin's own programs.
fn kept(t: *Tools, base: []const u8, kind: []const u8) ![]const u8 {
    const a = t.a;
    const names = try t.makeWith(try t.nativeCompiler(), try std.fmt.allocPrint(a, "{s}/lib/base.ray", .{t.root}), &.{}, "base.quick");
    var of: std.ArrayList(u8) = .empty;
    try of.appendSlice(a, names);
    try of.appendSlice(a, base);
    for ([_][]const u8{ "objects.zig", "start.s", "stop.s" }) |f| try of.appendSlice(a, try files.read(a, try std.fmt.allocPrint(a, "{s}/host/zig/native/quick/{s}", .{ t.root, f })));
    const dir = try native.keptAt(t, "quick", of.items);
    try std.Io.Dir.cwd().createDirPath(files.io, dir);
    try files.write(try std.fmt.allocPrint(a, "{s}/names.zig", .{dir}), names);
    try native.script(t, &.{ "quick", dir, kind, base });
    return files.read(a, try std.fmt.allocPrint(a, "{s}/objects-{s}", .{ dir, kind }));
}

// Where nghttp2 is, for a server (../nghttp2.sh, which gets it once).
fn nghttp2(t: *Tools) ![]const u8 {
    const a = t.a;
    var child = try std.process.spawn(files.io, .{
        .argv = &.{ "sh", try std.fmt.allocPrint(a, "{s}/host/zig/nghttp2.sh", .{t.root}) },
        .stdin = .ignore,
        .stdout = .pipe,
        .cwd = .{ .path = try std.fmt.allocPrint(a, "{s}/host/zig", .{t.root}) },
    });
    var path: std.ArrayList(u8) = .empty;
    var room: [4096]u8 = undefined;
    while (true) {
        const got = try std.posix.read(child.stdout.?.handle, &room);
        if (got == 0) break;
        try path.appendSlice(a, room[0..got]);
    }
    const end = try child.wait(files.io);
    if (end != .exited or end.exited != 0) return t.failed("raisin: getting nghttp2 failed", .{});
    return std.mem.trim(u8, path.items, " \n");
}

/// Zig's compiler, which stays (what it is told and says: lib/std/zig/Server.zig of its own).
const Zig = struct {
    child: std.process.Child,
    argv: []const []const u8,
    key: []const u8, // what it is for (Quick.zigFor)
    prog: []const u8, // the file that it compiles
    cache: []const u8,
    made: []const u8 = "",

    fn start(a: std.mem.Allocator, root: []const u8, key: []const u8, objects: []const []const u8, dir: []const u8) !Zig {
        var argv: std.ArrayList([]const u8) = .empty;
        if (files.env("ZIG")) |z| try argv.append(a, z) else try argv.appendSlice(a, &.{ "python3", "-m", "ziglang" });
        const prog = try std.fmt.allocPrint(a, "{s}/prog.zig", .{dir});
        try argv.appendSlice(a, &.{ "build-exe", "-OReleaseFast", "-fstrip", "-fno-llvm", "-fno-lld", "-fincremental", "-fno-omit-frame-pointer", "-lc", "--listen=-", if (files.env("RAISIN_ZIG_TIMES") != null) "--time-report" else "-fincremental", "--name", "program", "--cache-dir", try std.fmt.allocPrint(a, "{s}/cache", .{dir}) });
        try argv.appendSlice(a, objects);
        try argv.appendSlice(a, &.{
            "--dep",                                                                         "rt",
            "--dep",                                                                         "prog",
            try std.fmt.allocPrint(a, "-Mroot={s}/host/zig/native/quick/unit.zig", .{root}), try std.fmt.allocPrint(a, "-Mrt={s}/host/zig/native/rt_quick.zig", .{root}),
            "--dep",                                                                         "rt",
            try std.fmt.allocPrint(a, "-Mprog={s}", .{prog}),
        });
        const cache = try std.fmt.allocPrint(a, "{s}/cache", .{dir});
        return .{
            .child = try std.process.spawn(files.io, .{ .argv = argv.items, .stdin = .pipe, .stdout = .pipe }),
            .argv = argv.items,
            .key = try a.dupe(u8, key),
            .prog = prog,
            .cache = cache,
            .made = cache,
        };
    }

    // Started anew, with nothing of what it made before.
    fn again(z: *Zig) !void {
        z.child.kill(files.io);
        try std.Io.Dir.cwd().deleteTree(files.io, z.cache);
        z.child = try std.process.spawn(files.io, .{ .argv = z.argv, .stdin = .pipe, .stdout = .pipe });
        z.made = z.cache;
    }

    // source, compiled: what is wrong with it, or null: it is at z.made.
    fn update(z: *Zig, a: std.mem.Allocator, source: []const u8) !?[]const u8 {
        try files.write(z.prog, source);
        try z.child.stdin.?.writeStreamingAll(files.io, &std.mem.toBytes([2]u32{ 1, 0 }));
        while (true) {
            var head: [2]u32 = undefined;
            try z.read(std.mem.asBytes(&head));
            const body = try a.alloc(u8, head[1]);
            try z.read(body);
            if (head[0] == TIME_REPORT) z.times(a, body);
            if (head[0] != 1) continue;
            const extra = std.mem.readInt(u32, body[0..4], .little);
            if (extra > 0) return try std.mem.replaceOwned(u8, a, body[8 + 4 * @as(usize, extra) ..], "\x00", "\n");
            if (std.mem.eql(u8, z.made, z.cache)) z.made = try std.fmt.allocPrint(std.heap.c_allocator, "{s}/o/{s}/program", .{ z.made, (try files.list(a, try std.fmt.allocPrint(a, "{s}/o", .{z.made})))[0].name });
            return null; // (an empty list of errors)
        }
    }

    // With RAISIN_ZIG_TIMES in the environment, what Zig's compiler says it took (std.Build.abi.time_report's Stats,
    // in ms): a line on standard error for each program.
    const TIME_REPORT = 11;
    fn times(_: *Zig, a: std.mem.Allocator, body: []const u8) void {
        if (body.len < 88) return;
        var ms: [9]u64 = undefined;
        for (&ms, 0..) |*m, i| m.* = std.mem.readInt(u64, body[16 + 8 * i ..][0..8], .little) / std.time.ns_per_ms;
        files.put(2, std.fmt.allocPrint(a, "zig: parse {d}, astgen {d}, sema {d}, codegen {d}, link {d} ms of processors; files {d}, decls {d}, flush {d} ms\n", .{ ms[0], ms[1], ms[2], ms[3], ms[4], ms[5], ms[6], ms[8] }) catch return);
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
