//! What a compiled program asks of its host: the "host" imports (lib/runtime.ray
//! declares them; for programs with reactive variables, compiler/ext/reactive.ray).
//! The same for every engine that runs programs: E, engine_v8.zig's Program,
//! has
//!   Ref                 a function or value of the program's
//!   memory()            its memory
//!   stack(a, limit)     where each of its functions being called is, innermost
//!                       first (in the module, or as native code)
//!   callnames(a)        the library objects being called ("%dyn" frames)
//!   call(name, f)       calls an export with f: what came of it. Any stop
//!                       that isn't a program's error goes on up: error.Passing
//!   debug               what trace.zig asks where each of those is
const std = @import("std");
const files = @import("files.zig");
const floats = @import("floats.zig");
const trace = @import("trace.zig");
const zones = @import("zones.zig");

const gpa = std.heap.c_allocator;

pub const Stream = enum { out, err, feed };

/// Whose program it is: where its output goes, and its input comes from.
pub const Client = struct {
    pub const VTable = struct {
        /// To standard output (.out) or error (.err), or what a program with
        /// reactive variables tells its host (.feed): lines, in pieces.
        write: *const fn (*Client, Stream, []const u8) void,
        /// The next line of input; null: none is due. before: 0, or at a sync
        /// point the source line that it is before.
        /// error.Refused: the client's why says why the program can't go on.
        line: *const fn (*Client, before: i32) anyerror!?[]const u8 = noLine,
        read: *const fn (*Client, std.mem.Allocator, []const u8) anyerror![]u8 = readDisk,
        /// Files written by one update, all or none: null, or why not.
        save: *const fn (*Client, std.mem.Allocator, []const files.Output, Writer) anyerror!?[]const u8 = saveDisk,
        /// The program asks for the time, which is now: what it is told
        /// ("<seconds> <nanoseconds>"; it lasts until the next question).
        clock: *const fn (*Client, now: []const u8) []const u8 = ownClock,
    };
    /// Whose files these are: written by a write_file of the program, or
    /// by an update of a reactive one (or its startup), at its end.
    pub const Writer = enum { call, update };

    vtable: *const VTable,
    why: []const u8 = "", // of error.Refused
    /// The program lives on after its last line, or its top level, for
    /// Program.again: a reactive one (.input), or one of raisin's own whose
    /// functions are called (.entry: system/host.ray).
    keeps: enum { no, input, entry } = .no,

    fn noLine(_: *Client, _: i32) anyerror!?[]const u8 {
        return null;
    }
    fn ownClock(_: *Client, now: []const u8) []const u8 {
        return now;
    }
    fn readDisk(_: *Client, a: std.mem.Allocator, path: []const u8) anyerror![]u8 {
        return files.read(a, path);
    }
    fn saveDisk(_: *Client, a: std.mem.Allocator, all: []const files.Output, _: Writer) anyerror!?[]const u8 {
        return files.writeAll(a, all);
    }
};

/// Why a program stopped: it called exit, or it failed.
pub const Raised = struct {
    exit: ?i32 = null,
    message: []const u8 = "",
    plain: bool = false, // no "Error in <builtin>" prefix
    internal: bool = false, // the host itself can't go on
    stack: []const u32 = &.{},
    callnames: []const []const u8 = &.{},
};

/// Is it the program's own error, which it can catch?
pub fn caught(r: *const Raised) bool {
    return r.exit == null and !r.internal;
}

pub const Stop = error{
    Raised, // h.raised says why
    Passing, // on its way up already
    OutOfMemory,
};

const ALL = 200000; // starlark-go tracebacks can be 100,000 frames deep

pub fn Host(comptime E: type) type {
    return struct {
        const Self = @This();

        engine: *E,
        client: *Client,
        args: []const []const u8,
        raised: *Raised = undefined,
        // (the last few errors: more than one can be on its way up, when one
        // is caught, and thrown again later)
        errors: [16]std.heap.ArenaAllocator = @splat(.init(gpa)),
        next_error: usize = 0,
        scratch: std.heap.ArenaAllocator = .init(gpa),
        loaded: []const u8 = "", // what file_chunk copies from
        out_path: []const u8 = "",
        out: std.ArrayList(u8) = .empty,
        held: ?std.ArrayList(files.Output) = null, // files written during a transaction
        // of the calls on the stack, those outside the innermost try_call, or
        // of another program, which had this one called
        outer: usize = 0,
        kept_call: ?E.Ref = null, // what Client.keeps is about
        tries: usize = 0,
        kept: std.StringHashMapUnmanaged(Kept) = .empty, // "file:line:col: message" -> its traceback
        kept_arena: std.heap.ArenaAllocator = .init(gpa),
        caught_at: struct { file: []const u8 = "", col: i32 = 0 } = .{},

        const Kept = struct { message: []const u8, plain: bool, stack: []const u32, callnames: []const []const u8 };

        pub fn deinit(h: *Self) void {
            for (&h.errors) |*x| x.deinit();
            h.scratch.deinit();
            h.kept_arena.deinit();
            h.kept.deinit(gpa);
            h.out.deinit(gpa);
            gpa.free(h.loaded);
            gpa.free(h.out_path);
        }

        fn mem(h: *Self, ptr: i32, len: i32) []u8 {
            return h.engine.memory()[@intCast(ptr)..][0..@intCast(len)];
        }

        fn load(h: *Self, bytes: []const u8) !i32 {
            const copy = try gpa.dupe(u8, bytes);
            gpa.free(h.loaded);
            h.loaded = copy;
            return @intCast(copy.len);
        }

        /// Says what went wrong, on standard error; the exit status.
        pub fn report(h: *Self, r: *const Raised) i32 {
            if (r.exit) |code| return code;
            if (r.internal) return h.reportTrap(r.message, r.stack);
            h.printError(r.message, h.mine(r.stack), r.plain, r.callnames) catch {};
            return 1;
        }

        fn mine(h: *Self, stack: []const u32) []const u32 {
            return stack[0 .. stack.len - @min(h.outer, stack.len)];
        }

        fn printError(h: *Self, message: []const u8, stack: []const u32, plain: bool, callnames: []const []const u8) error{OutOfMemory}!void {
            var arena: std.heap.ArenaAllocator = .init(gpa);
            defer arena.deinit();
            const a = arena.allocator();
            const all = try trace.frames(a, h.engine.debug, stack, plain, callnames);
            h.client.vtable.write(h.client, .err, trace.format(a, all, message, plain) catch return error.OutOfMemory);
        }

        /// A trap: still a traceback, but this is an internal error.
        pub fn reportTrap(h: *Self, message: []const u8, stack: []const u32) i32 {
            const text = std.mem.concat(gpa, u8, &.{ "internal error: ", message }) catch "internal error";
            h.printError(text, h.mine(stack), false, &.{}) catch {};
            return 3;
        }

        // ---- the imports

        pub fn write(h: *Self, fd: i32, ptr: i32, len: i32) !void {
            const data = h.mem(ptr, len);
            switch (fd) {
                2 => h.client.vtable.write(h.client, .err, data),
                3 => try h.out.appendSlice(gpa, data),
                4 => h.client.vtable.write(h.client, .feed, data),
                else => h.client.vtable.write(h.client, .out, data),
            }
        }

        fn raise(h: *Self, r: Raised) Stop {
            const arena = &h.errors[h.next_error];
            h.next_error = (h.next_error + 1) % h.errors.len;
            _ = arena.reset(.{ .retain_with_limit = 1 << 16 });
            const a = arena.allocator();
            const e = try a.create(Raised);
            e.* = r;
            if (r.exit == null) {
                e.message = try a.dupe(u8, r.message);
                e.stack = try h.engine.stack(a, ALL);
                e.callnames = try h.engine.callnames(a);
            }
            h.raised = e;
            return error.Raised;
        }

        pub fn exit(h: *Self, code: i32) Stop!void {
            return h.raise(.{ .exit = code });
        }

        pub fn fail(h: *Self, ptr: i32, len: i32, plain: i32) Stop!void {
            return h.raise(.{ .message = h.mem(ptr, len), .plain = plain != 0 });
        }

        /// The host itself can't go on.
        pub fn broken(h: *Self, message: []const u8) Stop {
            return h.raise(.{ .message = message, .internal = true });
        }

        /// An error that the program is about to catch (contagious None):
        /// where it happened, for the program; the traceback, if asked.
        pub fn caught(h: *Self, ptr: i32, len: i32, plain: i32, report_: i32) Stop!i32 {
            _ = h.scratch.reset(.retain_capacity);
            const a = h.scratch.allocator();
            // (before the names, which are read through the same memory)
            const message = if (report_ != 0) try a.dupe(u8, h.mem(ptr, len)) else "";
            const names = try h.engine.callnames(a);
            // (most of these errors are never shown: only the innermost frames
            // are looked at, enough for where it happened, nearly always)
            var stack = try h.engine.stack(a, 8);
            var all = try trace.frames(a, h.engine.debug, stack, plain != 0, names);
            if (all.len == 0 or report_ != 0) {
                stack = try h.engine.stack(a, ALL);
                stack = @constCast(h.mine(stack));
                if (all.len == 0) all = try trace.frames(a, h.engine.debug, stack, plain != 0, names);
            }
            const at: trace.Frame = if (all.len > 0) all[all.len - 1] else .{ .file = "", .line = 0, .col = 0, .name = "", .builtin = null };
            if (report_ != 0) {
                const k = h.kept_arena.allocator();
                const key = try std.fmt.allocPrint(k, "{s}:{d}:{d}: {s}", .{ at.file, at.line, at.col, message });
                const slot = try h.kept.getOrPut(gpa, key);
                // (the first: the same error at the same place, made again
                // through other calls, shows where it first happened)
                if (!slot.found_existing) {
                    const own = try k.alloc([]const u8, names.len);
                    for (own, names) |*o, n| o.* = try k.dupe(u8, n);
                    slot.value_ptr.* = .{ .message = try k.dupe(u8, message), .plain = plain != 0, .stack = try k.dupe(u32, stack), .callnames = own };
                }
            }
            h.caught_at = .{ .file = at.file, .col = @intCast(at.col) };
            return @intCast(at.line);
        }

        pub fn report_error(h: *Self, ptr: i32, len: i32) !i32 {
            if (len < 0) {
                h.kept.clearRetainingCapacity();
                _ = h.kept_arena.reset(.retain_capacity);
                return 0;
            }
            const k = h.kept.get(h.mem(ptr, len)) orelse return 0;
            try h.printError(k.message, k.stack, k.plain, k.callnames);
            return 1;
        }

        pub fn caught_file(h: *Self) !i32 {
            return h.load(h.caught_at.file); // read with file_chunk, like a file
        }

        pub fn caught_col(h: *Self) i32 {
            return h.caught_at.col;
        }

        /// Effects (files written) during a transaction: 0 begins one, 1 commits
        /// it, 2 aborts it.
        pub fn txn(h: *Self, op: i32) !i32 {
            if (op == 0) {
                h.held = .empty;
                return -1;
            }
            var held = h.held orelse return -1;
            h.held = null;
            defer {
                for (held.items) |f| {
                    gpa.free(f.path);
                    gpa.free(f.data);
                }
                held.deinit(gpa);
            }
            if (op != 1 or held.items.len == 0) return -1;
            var arena: std.heap.ArenaAllocator = .init(gpa);
            defer arena.deinit();
            const a = arena.allocator();
            const reason = (h.client.vtable.save(h.client, a, held.items, .update) catch |e| files.why(e)) orelse return -1;
            var text: std.ArrayList(u8) = .empty;
            try text.appendSlice(a, reason);
            var seen: std.StringHashMapUnmanaged(void) = .empty;
            for (held.items) |f| {
                const path = files.named(f.path).path;
                if ((try seen.getOrPut(a, path)).found_existing) continue;
                try text.append(a, 0);
                try text.appendSlice(a, path);
            }
            return h.load(text.items);
        }

        pub fn file_size(h: *Self, ptr: i32, len: i32) i32 {
            const bytes = h.client.vtable.read(h.client, gpa, h.mem(ptr, len)) catch return -1;
            gpa.free(h.loaded);
            h.loaded = bytes;
            return @intCast(bytes.len);
        }

        pub fn file_chunk(h: *Self, off: i32, ptr: i32, n: i32) void {
            const from: usize = @min(@as(usize, @intCast(off)), h.loaded.len);
            const part = h.loaded[from..@min(from + @as(usize, @intCast(n)), h.loaded.len)];
            @memcpy(h.mem(ptr, n)[0..part.len], part);
        }

        pub fn out_begin(h: *Self, ptr: i32, len: i32) !void {
            gpa.free(h.out_path);
            h.out_path = try gpa.dupe(u8, h.mem(ptr, len));
            h.out.clearRetainingCapacity();
        }

        pub fn out_end(h: *Self) !i32 {
            if (h.held) |*held| {
                try held.append(gpa, .{ .path = try gpa.dupe(u8, h.out_path), .data = try gpa.dupe(u8, h.out.items) });
                return -1;
            }
            defer h.out.clearAndFree(gpa);
            var arena: std.heap.ArenaAllocator = .init(gpa);
            defer arena.deinit();
            const one = [_]files.Output{.{ .path = h.out_path, .data = h.out.items }};
            const reason = (h.client.vtable.save(h.client, arena.allocator(), &one, .call) catch |e| files.why(e)) orelse return -1;
            return h.load(reason);
        }

        pub fn arg_count(h: *Self) i32 {
            return @intCast(h.args.len);
        }
        pub fn arg_len(h: *Self, i: i32) i32 {
            return @intCast(h.args[@intCast(i)].len);
        }
        pub fn arg_copy(h: *Self, i: i32, ptr: i32) void {
            const arg = h.args[@intCast(i)];
            @memcpy(h.mem(ptr, @intCast(arg.len)), arg);
        }

        pub fn float_fmt(h: *Self, x: f64, conv: i32) i32 {
            var buf: floats.Buf = undefined;
            const s = floats.format(&buf, x, @intCast(conv));
            @memcpy(h.mem(0, @intCast(s.len)), s);
            return @intCast(s.len);
        }
        pub fn float_parse(h: *Self, ptr: i32, len: i32) i32 {
            const p = floats.parse(h.mem(ptr, len));
            std.mem.writeInt(u64, h.mem(0, 8)[0..8], @bitCast(p.value), .little);
            return @intFromEnum(p.status);
        }
        pub fn float_mod(_: *Self, x: f64, y: f64) f64 {
            return @rem(x, y);
        }
        pub fn floateq(_: *Self, x: f64, y: f64) i32 {
            return @intFromBool(floats.near(x, y));
        }

        pub fn time_query(h: *Self, ptr: i32, len: i32) i32 {
            var buf: [4096]u8 = undefined;
            const is_now = std.mem.eql(u8, h.mem(ptr, len), "now");
            var s = zones.answer(&buf, h.mem(ptr, len)) orelse return -1;
            if (is_now) s = h.client.vtable.clock(h.client, s);
            @memcpy(h.mem(0, @intCast(s.len)), s);
            return @intCast(s.len);
        }

        pub fn read_line(h: *Self, before: i32) !i32 {
            const l = h.client.vtable.line(h.client, before) catch |e| return h.broken(if (e == error.Refused) h.client.why else files.why(e));
            return h.load(l orelse return -1);
        }

        /// Call f(); on a Starlark error print its traceback (only the frames
        /// inside f) and return 1.
        pub fn try_call(h: *Self, f: E.Ref) Stop!i32 {
            const outer = h.outer;
            var arena: std.heap.ArenaAllocator = .init(gpa);
            defer arena.deinit();
            // (what was running before it isn't part of its traceback)
            h.outer = (try h.engine.stack(arena.allocator(), ALL)).len;
            defer h.outer = outer;
            const r = try h.engine.call("reactive_call0", f) orelse return 0;
            try h.printError(r.message, h.mine(r.stack), r.plain, r.callnames);
            return 1;
        }

        /// (--test) Call f(): -1, or the length of its error message (at 0).
        pub fn @"catch"(h: *Self, f: E.Ref) Stop!i32 {
            if (h.client.keeps == .entry and h.kept_call == null) {
                h.kept_call = h.engine.hold(f);
                return -1;
            }
            const r = try h.engine.call("test_call0", f) orelse return -1;
            const n: i32 = @intCast(@min(r.message.len, 65536));
            @memcpy(h.mem(0, n), r.message[0..@intCast(n)]);
            return n;
        }

        /// (--test) A test failure: one line, "@@test_error " + JSON {msg,
        /// frames}, frames being the Starlark call stack ("file:line:col"),
        /// outermost first. tests/upstream/oracle/main.go prints the same.
        pub fn test_error(h: *Self, ptr: i32, len: i32) !void {
            _ = h.scratch.reset(.retain_capacity);
            const a = h.scratch.allocator();
            const all = try trace.frames(a, h.engine.debug, try h.engine.stack(a, ALL), false, &.{});
            const where = try a.alloc([]const u8, all.len);
            for (where, all) |*w, f| w.* = try std.fmt.allocPrint(a, "{s}:{d}:{d}", .{ f.file, f.line, f.col });
            const json = std.json.fmt(.{ .msg = @as([]const u8, h.mem(ptr, len)), .frames = where }, .{});
            h.client.vtable.write(h.client, .err, try std.fmt.allocPrint(a, "@@test_error {f}\n", .{json}));
        }

        /// (--test) Does the regexp at 0 match the string after it?
        pub fn matches(h: *Self, plen: i32, slen: i32) Stop!i32 {
            return @intFromBool(try h.engine.matches(h.mem(0, plen), h.mem(plen, slen)));
        }

        pub fn print_i32(h: *Self, x: i32) void {
            h.print(x);
        }
        pub fn print_i64(h: *Self, x: i64) void {
            h.print(x);
        }
        pub fn print(h: *Self, x: anytype) void {
            var buf: [32]u8 = undefined;
            h.client.vtable.write(h.client, .out, std.fmt.bufPrint(&buf, "{d}\n", .{x}) catch unreachable);
        }

        /// Will the host call f() when there is input? Else the program waits
        /// for it itself.
        pub fn keep(h: *Self, f: E.Ref) i32 {
            if (h.client.keeps != .input or h.kept_call != null) return 0;
            h.kept_call = h.engine.hold(f);
            return 1;
        }
        /// A value that a line of the change feed is about: its number among
        /// those that another program reads, or -1: it is to be told as text.
        pub fn told(h: *Self, v: E.Ref) !i32 {
            return if (@hasDecl(E, "Values")) if (h.engine.gives) |x| x.add(v) else -1 else -1;
        }
        pub fn value(h: *Self, i: i32) Stop!E.Ref {
            if (@hasDecl(E, "Values")) if (h.engine.reads) |x| if (i >= 0 and i < x.list.items.len) return x.list.items[@intCast(i)];
            return h.broken("there is no such value");
        }
        /// Its text, by the program whose value it is.
        pub fn value_text(h: *Self, v: E.Ref) Stop!E.Ref {
            if (@hasDecl(E, "Values")) if (h.engine.reads) |x| return x.text(h.engine, v) orelse error.Passing;
            return h.broken("there is no program whose values these are");
        }
    };
}
