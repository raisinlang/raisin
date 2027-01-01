//! "raisin watch COMMAND": what bin/raisin does with a program (raisin watch prog.ray, raisin watch serve prog.ray, with
//! their options), and again each time that the program is saved, or a file that it is made of: what it loads, its annotations, templates,
//! descriptor set.
//!
//! Each is a command of its own, done by a process that stays (stay.zig), so that the compiler is warm. The commands note the
//! files that they read for it in a file, RAISIN_SEEN (files.seen).
//!
//! A program that still runs is stopped, and started again. A server goes over to the new program as it does with
//! `raisin serve --upgrade`: it keeps its state, and goes on as before if there is something wrong with the new one. Without a journal it is
//! started again, once the new one has no type errors.
const std = @import("std");
const files = @import("files.zig");
const serve = @import("serve.zig");
const live = @import("live.zig");
const stay = @import("stay.zig");

const c = std.c;
const Allocator = std.mem.Allocator;
const Child = std.process.Child;
const eql = std.mem.eql;
const starts = std.mem.startsWith;

const USAGE =
    \\usage: raisin watch [the options that raisin has for a program] <file.ray> [-- program args...]
    \\       raisin watch serve [the options of raisin serve] <program.ray>
    \\
;
const EVERY = 20; // ms, that files are looked at

var stopped: std.atomic.Value(bool) = .init(false);

fn say(comptime f: []const u8, args: anytype) void {
    files.put(2, std.fmt.allocPrint(std.heap.c_allocator, "raisin watch: " ++ f ++ "\n", args) catch return);
}

pub fn run(a: Allocator, args: []const [:0]const u8) !i32 {
    const file = for (args) |x| {
        if (std.mem.endsWith(u8, x, ".ray") and !starts(u8, x, "--")) break x;
    } else {
        files.put(2, USAGE);
        return 2;
    };
    var w = Watch{ .a = a, .args = args, .file = file, .own = try std.process.executablePathAlloc(files.io, a) };
    w.dir = try std.fmt.allocPrint(a, "{s}/raisin-watch-{d}-{x}", .{ files.env("TMPDIR") orelse "/tmp", c.getpid(), @as(u32, @truncate(@as(u64, @intCast(files.now())))) });
    if (c.mkdir(try a.dupeSentinel(u8, w.dir, 0), 0o700) != 0) return error.InputOutput;
    defer std.Io.Dir.cwd().deleteTree(files.io, w.dir) catch {};
    w.seen = try std.fmt.allocPrint(a, "{s}/seen", .{w.dir});
    w.env = try files.environ.clone(a);
    try w.env.put("RAISIN_SEEN", w.seen);
    if (args.len > 0 and eql(u8, args[0], "serve")) {
        var o = serve.Options{};
        for (args[1..]) |x| if (starts(u8, x, "--")) {
            _ = try o.take(a, x);
        };
        o.program = file;
        w.serves = true;
        w.journal = try serve.journalOf(a, &o);
    }
    const on = c.Sigaction{ .handler = .{ .handler = noted }, .mask = std.posix.sigemptyset(), .flags = 0 };
    for ([_]c.SIG{ .INT, .TERM, .HUP }) |s| _ = c.sigaction(s, &on, null);

    // (the first time without the one that stays, which takes longer to be warm. A server is told of it now: it starts what makes its
    // next program)
    const stays = stay.able and files.env("RAISIN_STAY") == null;
    const socket = try std.fmt.allocPrint(a, "{s}/stay", .{w.dir});
    if (stays) try w.env.put("RAISIN_STAY", socket);
    try w.start();
    var keeper: ?Child = null;
    if (stays) {
        keeper = try std.process.spawn(files.io, .{ .argv = if (w.serves) &.{ w.own, stay.STAY, (if (w.journal.len > 0) stay.Serves.upgrades else stay.Serves.anew).option(), socket } else &.{ w.own, stay.STAY, socket }, .stdin = .ignore });
    }
    defer if (keeper) |*k| k.kill(files.io);
    defer w.stop();
    while (!stopped.load(.monotonic)) {
        if (try w.changed()) {
            sleep(20); // (an editor may write several)
            _ = try w.changed();
            try w.again();
        } else sleep(EVERY);
        w.look();
    }
    return 130;
}

fn noted(_: c.SIG) callconv(.c) void {
    stopped.store(true, .monotonic);
}

fn sleep(ms: c_int) void {
    files.waitFor(-1, 0, ms);
}

const Watch = struct {
    a: Allocator,
    args: []const [:0]const u8,
    file: []const u8,
    own: []const u8,
    dir: []const u8 = "",
    seen: []const u8 = "",
    env: std.process.Environ.Map = undefined,
    serves: bool = false,
    journal: []const u8 = "", // a server's; none: it keeps nothing
    child: ?Child = null, // the program, while it runs
    began: i64 = 0, // the last command
    known: std.StringArrayHashMapUnmanaged(files.Stamp) = .empty,
    read: usize = 0, // of the file seen

    fn command(w: *Watch, args: []const []const u8, quiet: bool) !Child {
        w.began = files.now();
        const argv = try std.mem.concat(w.a, []const u8, &.{ &.{w.own}, args });
        return std.process.spawn(files.io, .{ .argv = argv, .environ_map = &w.env, .stdout = if (quiet) .ignore else .inherit });
    }

    fn start(w: *Watch) !void {
        const args = try w.a.alloc([]const u8, w.args.len);
        for (args, w.args) |*to, x| to.* = x;
        w.child = try w.command(args, false);
    }

    fn stop(w: *Watch) void {
        const child = if (w.child) |*x| x else return;
        _ = c.kill(child.id.?, .TERM);
        _ = child.wait(files.io) catch {};
        w.child = null;
    }

    // Has the program ended?
    fn look(w: *Watch) void {
        const child = if (w.child) |*x| x else return;
        var status: c_int = 0;
        if (c.waitpid(child.id.?, &status, c.W.NOHANG) != child.id.?) return;
        w.child = null;
        const code = (status >> 8) & 0xff;
        if (status & 0x7f != 0) say("ended by signal {d}; waiting for a change", .{status & 0x7f}) else if (code != 0) say("ended with status {d}; waiting for a change", .{code}) else say("done; waiting for a change", .{});
    }

    fn again(w: *Watch) !void {
        if (w.child != null and w.serves) {
            if (w.journal.len > 0) {
                // (one that has just begun can't be asked yet)
                while (w.child != null and !stopped.load(.monotonic)) : (w.look()) {
                    if (try live.connect(w.a, w.journal)) |fd| {
                        _ = c.close(fd);
                        return w.upgrade();
                    }
                    sleep(EVERY);
                }
            } else {
                const options = try w.some(&.{ "--descriptor_set=", "--starlarkcompat" });
                const pages = for (w.args) |x| {
                    if (starts(u8, x, "--templates=")) break x["--templates=".len..];
                } else std.fs.path.dirname(w.file) orelse ".";
                var check = try w.command(try std.mem.concat(w.a, []const u8, &.{ &.{ "check", "--print" }, options, &.{ try std.fmt.allocPrint(w.a, "--forms={s}", .{pages}), w.file } }), true);
                if (!fine(try check.wait(files.io))) return say("the server goes on as before", .{});
            }
        }
        if (stopped.load(.monotonic)) return;
        w.stop();
        try w.start();
    }

    fn upgrade(w: *Watch) !void {
        const options = try w.some(&.{ "--journal=", "--templates=", "--descriptor_set=", "--mode=", "--replay", "--release" });
        var asked = try w.command(try std.mem.concat(w.a, []const u8, &.{ &.{ "serve", "--upgrade" }, options, &.{w.file} }), false);
        _ = try asked.wait(files.io); // (it says how it went)
    }

    fn some(w: *Watch, names: []const []const u8) ![]const []const u8 {
        var out: std.ArrayList([]const u8) = .empty;
        for (w.args) |x| for (names) |n| if (starts(u8, x, n)) {
            try out.append(w.a, x);
            break;
        };
        return out.items;
    }

    fn fine(t: Child.Term) bool {
        return t == .exited and t.exited == 0;
    }

    // Has a file changed since it was looked at last, or since the command that read it began?
    fn changed(w: *Watch) !bool {
        var any = false;
        for (w.known.keys(), w.known.values()) |path, *was| {
            const now = files.Stamp.of(path);
            if (std.meta.eql(now.ms, was.ms) and std.meta.eql(now.size, was.size)) continue;
            was.* = now;
            any = true;
        }
        if (w.known.count() == 0) try w.add(w.file, &any);
        const text = files.read(w.a, w.seen) catch return any;
        defer w.a.free(text);
        const end = if (std.mem.lastIndexOfScalar(u8, text, '\n')) |i| i + 1 else 0;
        if (end > w.read) {
            var lines = std.mem.tokenizeScalar(u8, text[w.read..end], '\n');
            while (lines.next()) |l| try w.add(l, &any);
            w.read = end;
        }
        return any;
    }

    fn add(w: *Watch, name: []const u8, any: *bool) !void {
        if (std.mem.endsWith(u8, name, ".serve.ray")) return; // (what serve.ray derives, each time)
        const path = try files.resolve(w.a, name);
        const at = try w.known.getOrPut(w.a, path);
        if (at.found_existing) return;
        at.value_ptr.* = .of(path);
        if (at.value_ptr.ms) |ms| {
            if (ms * 1e6 > @as(f64, @floatFromInt(w.began))) any.* = true;
        }
    }
};
