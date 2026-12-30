//! Runs the program that is built into this one as native code (lib/zig.ray),
//! for host.zig.
const std = @import("std");
const host = @import("host.zig");
const files = @import("files.zig");
const wasm = @import("wasm.zig");
const rt = @import("rt");
const prog = @import("prog");

const gpa = std.heap.c_allocator;
const Host = host.Host(Program);

/// (See engine_v8.zig's. After it is a page that can't be used, so that going
/// on is a fault.)
pub const STACK = 512 << 20;

extern fn raisin_gc_init(stack: usize, options: ?[*:0]const u8) [*]usize;

/// What ended a call of the program's, and is on its way to who made it.
const Passing = union(enum) {
    raised: *const host.Raised,
    trap: struct { why: []const u8, stack: []const u32 },
    thrown: usize, // its own exception, for one of its own handlers
};

pub const Program = struct {
    pub const Ref = usize;

    debug: Debug = .{},
    host: Host,
    top: usize, // where its stack begins
    passing: Passing = undefined,

    /// The exit status, as engine_v8.zig's.
    pub fn run(client: *host.Client, args: []const []const u8) !i32 {
        const p = &the;
        p.* = .{ .host = .{ .engine = p, .client = client, .args = args }, .top = @frameAddress() };
        const options = files.env("RAISIN_GC") orelse "heap-size-policy=growable";
        rt.mut.* = raisin_gc_init(p.top + 16, try gpa.dupeSentinel(u8, options, 0));
        rt.trapped.* = &trapped;
        rt.uncaught.* = &uncaught;
        mine = true;
        try faults();
        var none: u8 = 0;
        if (rt.raisin_guard(&none, &start) == 0) return 0;
        return switch (p.passing) {
            .raised => |r| p.host.report(r),
            .trap => |t| p.host.reportTrap(t.why, t.stack),
            .thrown => p.host.reportTrap("an exception that nothing caught", &.{}),
        };
    }

    fn start(_: *anyopaque) callconv(.c) c_int {
        prog.init();
        prog.exports.main();
        return 0;
    }

    // ---- for host.zig

    pub fn memory(_: *Program) []u8 {
        return rt.mem;
    }

    pub fn stack(p: *Program, a: std.mem.Allocator, limit: usize) ![]u32 {
        return p.walk(a, limit, null, @frameAddress());
    }

    // The calls that the frame at fp and those before it are in (functions keep
    // the address of their caller's frame at the beginning of their own, and
    // after it where they return to).
    fn walk(p: *Program, a: std.mem.Allocator, limit: usize, at: ?usize, from: usize) ![]u32 {
        p.debug.read();
        var out: std.ArrayList(u32) = .empty;
        if (at) |x| if (p.debug.at(x)) |i| try out.append(a, i);
        var fp = from;
        while (fp != 0 and fp < p.top and fp % 8 == 0 and out.items.len < limit) {
            const frame: *const [2]usize = @ptrFromInt(fp);
            if (p.debug.at(frame[1])) |i| try out.append(a, i);
            if (frame[0] <= fp) break;
            fp = frame[0];
        }
        return out.items;
    }

    pub fn callnames(p: *Program, a: std.mem.Allocator) ![]const []const u8 {
        if (!@hasDecl(prog.exports, "callname_count")) return &.{};
        const names = try a.alloc([]const u8, @intCast(prog.exports.callname_count()));
        for (names, 0..) |*out, i| out.* = try a.dupe(u8, p.memory()[0..@intCast(prog.exports.callname_get(@intCast(i)))]);
        return names;
    }

    pub fn hold(_: *Program, f: Ref) Ref {
        return f; // (the collector doesn't move it, but nor does it see it here: no program is kept yet)
    }

    pub fn call(p: *Program, comptime name: []const u8, f: Ref) host.Stop!?*const host.Raised {
        if (!@hasDecl(prog.exports, name)) return p.host.broken("this program has no " ++ name);
        const S = struct {
            fn go(c: *anyopaque) callconv(.c) c_int {
                const given: *const Ref = @ptrCast(@alignCast(c));
                const g = @field(prog.exports, name);
                _ = g(given.*);
                return 0;
            }
        };
        var given = f;
        if (rt.raisin_guard(&given, &S.go) == 0) return null;
        if (p.passing == .raised and host.caught(p.passing.raised)) return p.passing.raised;
        return error.Passing;
    }

    pub fn matches(p: *Program, _: []const u8, _: []const u8) host.Stop!bool {
        return p.host.broken("no regular expressions in native programs"); // (only starlark-go's tests ask)
    }
};

var the: Program = undefined;

/// Which calls of the program's are at which addresses: what trace.zig asks.
/// Each of a stack's is the index of the mark after it.
const Debug = struct {
    marks: []Place = &.{}, // by address
    ready: bool = false,
    files: []const []const u8 = &.{},
    builtins: []const []const u8 = &.{},
    funcs: []wasm.Func = &.{},
    pos: []wasm.Pos = &.{},

    const Place = struct { address: usize, func: u32, tag: u32 };

    // Read when it is first needed: most programs have no errors.
    fn read(d: *Debug) void {
        if (d.ready) return;
        d.ready = true;
        var w = wasm.Debug{ .bytes = "", .ends = &.{} };
        w.names(gpa, prog.raisin_debug) catch return;
        w.places(gpa, prog.raisin_pos) catch return;
        d.files = w.files;
        d.builtins = w.builtins;
        d.funcs = w.funcs;
        d.pos = w.pos;
        const all = rt.marks();
        d.marks = gpa.alloc(Place, all.len) catch return;
        for (d.marks, all) |*p, *m| p.* = .{ .address = m.address(), .func = m.func, .tag = m.tag };
        std.mem.sortUnstable(Place, d.marks, {}, struct {
            fn less(_: void, x: Place, y: Place) bool {
                // (at one address: the end of a call, and the beginning of the next)
                return x.address < y.address or (x.address == y.address and x.func != rt.BEFORE and y.func == rt.BEFORE);
            }
        }.less);
    }

    fn at(d: *const Debug, address: usize) ?u32 {
        var lo: usize = 0;
        var hi = d.marks.len;
        while (lo < hi) { // the first at or after it
            const mid = (lo + hi) / 2;
            if (d.marks[mid].address < address) lo = mid + 1 else hi = mid;
        }
        if (lo == 0 or lo == d.marks.len or d.marks[lo].func == rt.BEFORE or d.marks[lo - 1].func != rt.BEFORE) return null;
        return @intCast(lo);
    }

    pub fn indexAt(d: *const Debug, i: usize) usize {
        return d.marks[i].func;
    }
    pub fn func(d: *const Debug, index: usize) wasm.Func {
        return if (index < d.funcs.len) d.funcs[index] else .{};
    }
    pub fn tagAt(d: *const Debug, _: usize, i: usize, _: ?usize) ?usize {
        const tag = d.marks[i].tag;
        return if (tag == 0) null else tag - 1;
    }
};

// ---- what stops a program

fn trapped(t: rt.Trap) callconv(.c) noreturn {
    @branchHint(.cold);
    fault(t.why(), null, @frameAddress());
}

fn fault(why: []const u8, at: ?usize, fp: usize) noreturn {
    const all = the.walk(gpa, 200000, at, fp) catch &.{};
    the.passing = .{ .trap = .{ .why = why, .stack = all } };
    rt.unwind();
}

fn uncaught() callconv(.c) noreturn {
    the.passing = .{ .thrown = rt.thrown.* };
    rt.unwind();
}

threadlocal var mine: bool = false; // is this the thread that the program runs in?

// Its stack ran out, or it used a null reference: found by the processor.
fn faults() !void {
    const room = try std.heap.page_allocator.alloc(u8, 256 << 10); // (there is none left on its own stack)
    const other = std.posix.stack_t{ .sp = room.ptr, .flags = 0, .size = room.len };
    if (std.c.sigaltstack(&other, null) != 0) return error.Unexpected;
    var act = std.posix.Sigaction{
        .handler = .{ .sigaction = &faulted },
        .mask = std.posix.sigemptyset(),
        .flags = std.posix.SA.SIGINFO | std.posix.SA.ONSTACK | std.posix.SA.NODEFER,
    };
    std.posix.sigaction(.SEGV, &act, null);
    std.posix.sigaction(.BUS, &act, null);
}

fn faulted(sig: std.posix.SIG, info: *const std.posix.siginfo_t, context: ?*anyopaque) callconv(.c) void {
    const c = std.debug.cpu_context.fromPosixSignalContext(context);
    if (!mine or c == null) { // not the program's: end as if there were no handler
        const act = std.posix.Sigaction{ .handler = .{ .handler = std.posix.SIG.DFL }, .mask = std.posix.sigemptyset(), .flags = 0 };
        std.posix.sigaction(sig, &act, null);
        return;
    }
    const at = @intFromPtr(info.fields.sigfault.addr);
    const pc: usize = @intCast(c.?.getPc());
    const fp: usize = @intCast(c.?.getFp());
    const deep = at < the.top -| (STACK - (4 << 20)) and at > the.top -| (STACK + (4 << 20));
    fault(if (deep) "Maximum call stack size exceeded" else rt.Trap.why(.null), pc, fp);
}

// ---- the host functions, as the program calls them

fn result(comptime T: type) type {
    return if (@typeInfo(T) == .error_union) @typeInfo(T).error_union.payload else T;
}

fn done(got: anytype) result(@TypeOf(got)) {
    if (@typeInfo(@TypeOf(got)) != .error_union) return got;
    return got catch |e| {
        switch (@as(anyerror, e)) {
            error.Passing => if (the.passing == .thrown) rt.throw(the.passing.thrown),
            error.Raised => the.passing = .{ .raised = the.host.raised },
            else => {
                _ = @intFromError(the.host.broken(@errorName(e)));
                the.passing = .{ .raised = the.host.raised };
            },
        }
        rt.unwind();
    };
}

fn wrapped(comptime name: []const u8) Wrapped(name) {
    const f = @field(Host, name);
    const P = @typeInfo(@TypeOf(f)).@"fn".param_types;
    const R = result(@typeInfo(@TypeOf(f)).@"fn".return_type.?);
    const h = &the.host;
    return switch (P.len) {
        1 => struct {
            fn go() callconv(.c) R {
                return done(f(h));
            }
        }.go,
        2 => struct {
            fn go(a: P[1].?) callconv(.c) R {
                return done(f(h, a));
            }
        }.go,
        3 => struct {
            fn go(a: P[1].?, b: P[2].?) callconv(.c) R {
                return done(f(h, a, b));
            }
        }.go,
        4 => struct {
            fn go(a: P[1].?, b: P[2].?, c: P[3].?) callconv(.c) R {
                return done(f(h, a, b, c));
            }
        }.go,
        5 => struct {
            fn go(a: P[1].?, b: P[2].?, c: P[3].?, d: P[4].?) callconv(.c) R {
                return done(f(h, a, b, c, d));
            }
        }.go,
        else => @compileError(name),
    };
}

fn Wrapped(comptime name: []const u8) type {
    const F = @typeInfo(@TypeOf(@field(Host, name))).@"fn";
    const P = F.param_types;
    const R = result(F.return_type.?);
    return switch (P.len) {
        1 => fn () callconv(.c) R,
        2 => fn (P[1].?) callconv(.c) R,
        3 => fn (P[1].?, P[2].?) callconv(.c) R,
        4 => fn (P[1].?, P[2].?, P[3].?) callconv(.c) R,
        5 => fn (P[1].?, P[2].?, P[3].?, P[4].?) callconv(.c) R,
        else => @compileError(name),
    };
}

pub const imports = struct {
    pub const write = wrapped("write");
    pub const exit = wrapped("exit");
    pub const fail = wrapped("fail");
    pub const caught = wrapped("caught");
    pub const report_error = wrapped("report_error");
    pub const caught_file = wrapped("caught_file");
    pub const caught_col = wrapped("caught_col");
    pub const txn = wrapped("txn");
    pub const file_size = wrapped("file_size");
    pub const file_chunk = wrapped("file_chunk");
    pub const out_begin = wrapped("out_begin");
    pub const out_end = wrapped("out_end");
    pub const arg_count = wrapped("arg_count");
    pub const arg_len = wrapped("arg_len");
    pub const arg_copy = wrapped("arg_copy");
    pub const float_fmt = wrapped("float_fmt");
    pub const float_parse = wrapped("float_parse");
    pub const float_mod = wrapped("float_mod");
    pub const floateq = wrapped("floateq");
    pub const time_query = wrapped("time_query");
    pub const read_line = wrapped("read_line");
    pub const try_call = wrapped("try_call");
    pub const @"catch" = wrapped("catch");
    pub const test_error = wrapped("test_error");
    pub const matches = wrapped("matches");
    pub const print_i32 = wrapped("print_i32");
    pub const print_i64 = wrapped("print_i64");
    pub const keep = wrapped("keep");
    pub const told = wrapped("told");
    pub const value = wrapped("value");
    pub const value_text = wrapped("value_text");
};

// (for the program's other parts)
comptime {
    for (@typeInfo(imports).@"struct".decl_names) |name| @export(&@field(imports, name), .{ .name = "raisin_h_" ++ name });
}
