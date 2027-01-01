//! Runs the programs that are built into this one as native code (lib/zig.ray),
//! for host.zig: with what engine_v8.zig has of the same name. Each is a unit
//! (native/common.zig), and so is the base that they are compiled against
//! (compiler/link.ray); they share a thread, a stack and a collector. A
//! unit can be run several times at once, and the base is part of every run,
//! by this: its variables are in one place, so those of other runs are kept
//! aside meanwhile.
const std = @import("std");
const host = @import("host.zig");
const files = @import("files.zig");
const wasm = @import("wasm.zig");
const common = @import("native/common.zig");

const gpa = std.heap.c_allocator;
const Host = host.Host(Program);

/// (See engine_v8.zig's. After it is a page that can't be used, so that going
/// on is a fault.)
pub const STACK = 512 << 20;

extern fn raisin_gc_init(stack: usize, options: ?[*:0]const u8, types: [*]const common.Type, log: ?[*:0]const u8) void;
extern fn raisin_gc_idle(mut: [*]usize) c_int;

/// What ended a call of a program's, and is on its way to who made it.
const Passing = union(enum) {
    raised: *const host.Raised,
    trap: struct { why: []const u8, stack: []const u32 },
    thrown: usize, // its own exception, for one of its own handlers
};

// ---- the units: which there are, build.sh decides

const NAMES = common.UNITS;

pub const Module = struct {
    unit: *const common.Unit,
    marks: Marks,
    debug: Debug = undefined,
    vars: []u8, // where its code has its variables
    first: []const u8, // as they are before it runs (none is an object)
    in_place: ?*Program = null, // whose are there
    ready: bool = false, // has it made what is the same for each run?
    active: bool = false, // is it being called?

    fn of(u: *const common.Unit) !Module {
        const vars = u.vars[0 .. @intFromPtr(u.vars_end) - @intFromPtr(u.vars)];
        return .{ .unit = u, .marks = .{ .unit = u }, .vars = vars, .first = try gpa.dupe(u8, vars) };
    }
    fn init(m: *Module) void {
        if (!m.ready) m.unit.init();
        m.ready = true;
    }

    // Puts p's variables in place, and those that are there aside, at `at` of what is a program's.
    fn place(m: *Module, p: *Program, at: usize) !void {
        if (m.in_place == p) return;
        if (m.in_place) |other| {
            // (release/main.ray's are more, but it never runs twice at once)
            if (at + m.vars.len > aside[other.index].len) return error.TooManyVariables;
            @memcpy(aside[other.index][at..][0..m.vars.len], m.vars);
        }
        m.in_place = p;
        @memcpy(m.vars, if (p.began) aside[p.index][at..][0..m.vars.len] else m.first);
    }
};

var base: Module = undefined;
var modules: [NAMES.len]?Module = undefined;
var bottom: usize = 0; // where the stack begins

fn unitOf(comptime name: []const u8) ?*const common.Unit {
    return @extern(?*const common.Unit, .{ .name = "raisin_unit_" ++ name, .linkage = .weak });
}

/// Before anything else here, by the thread that runs programs, near the beginning of its stack.
pub fn start() !void {
    bottom = @frameAddress() + 16;
    inline for (NAMES, &modules) |name, *m| {
        m.* = null;
        if (unitOf(name)) |u| {
            m.* = try .of(u);
            m.*.?.debug = .{ .own = &m.*.?.marks, .base = &base.marks };
        }
    }
    base = try .of(unitOf("base").?);
    common.raisin_mem_len = base.unit.memory;
    const options = files.env("RAISIN_GC") orelse "heap-size-policy=growable";
    const log: ?[*:0]const u8 = if (files.env("RAISIN_GC_LOG")) |f| try gpa.dupeSentinel(u8, f, 0) else null; // (native/whippet.c)
    raisin_gc_init(bottom, try gpa.dupeSentinel(u8, options, 0), base.unit.types.?, log);
    mine = true;
    base.init();
    try faults();
}

/// By the thread that runs programs, while it waits for work: collects now, if the next collection
/// would take long, or is near (native/collector.c). Did it?
pub fn idle() bool {
    return raisin_gc_idle(common.raisin_mut) != 0;
}

/// Is this the thread that runs programs?
pub fn isHere() bool {
    return mine;
}

/// null: it isn't built into this.
pub fn module(name: []const u8) ?*Module {
    for (NAMES, &modules) |n, *m| if (std.mem.eql(u8, n, name)) return if (m.*) |*x| x else null;
    return null;
}

/// (As tools.zig's: what system.zig and journal.zig ask of it.)
pub const Tools = struct {
    a: std.mem.Allocator,
    why: []const u8 = "", // of error.Failed: all that is to be said

    pub fn failed(t: *Tools, comptime f: []const u8, args: anytype) error{ Failed, OutOfMemory } {
        t.why = try std.fmt.allocPrint(t.a, f ++ "\n", args);
        return error.Failed;
    }

    /// (The other kind has a compiler to let go of.)
    pub fn rests(_: *Tools) void {}

    pub fn system(t: *Tools, dir: []const u8) !*Module {
        return t.reactive(dir);
    }

    pub fn reactive(t: *Tools, name: []const u8) !*Module {
        return module(name) orelse t.failed("raisin: {s} isn't built into this program", .{name});
    }

    pub fn load(t: *Tools, _: []const u8) !*Module {
        return t.failed("the program of that release runs in V8, which a native program hasn't. `" ++ (if (@hasDecl(@import("root"), "serves")) "bin/raisin serve --journal=FILE" else "bin/raisin --journal=FILE --releases") ++ " PROGRAM` has the journal go over from it to a native one", .{});
    }

    pub fn ownChecker(t: *Tools) !*Module {
        return t.load("");
    }
};

// Programs are here, and their variables while they aren't in place, where the
// collector finds what they refer to: it looks through all of a program's own data.
var programs: [8]?Program = @splat(null);
var aside: [programs.len][1 << 15]u8 align(8) = undefined; // (the base's, then its own)

var now: ?*Program = null; // the one that runs

pub const Program = struct {
    pub const Ref = usize;

    module: *Module,
    debug: *Debug,
    host: Host,
    index: usize,
    mem: []u8, // what it shares with the host
    began: bool = false,
    top: usize = 0, // where its part of the stack begins
    passing: Passing = undefined,

    /// The exit status, as engine_v8.zig's.
    pub fn run(m: *Module, client: *host.Client, args: []const []const u8, comptime _: []const u8, _: []const i64) !i32 {
        const p = try make(m, client, args);
        defer p.close();
        return p.enter(.begin);
    }

    /// As engine_v8.zig's.
    pub fn open(m: *Module, client: *host.Client, args: []const []const u8, status: *i32) !?*Program {
        const p = try make(m, client, args);
        status.* = try p.enter(.begin);
        if (status.* == 0 and p.host.kept_call != null) return p;
        p.close();
        return null;
    }

    fn make(m: *Module, client: *host.Client, args: []const []const u8) !*Program {
        const i = for (programs, 0..) |x, i| {
            if (x == null) break i;
        } else return error.TooManyPrograms;
        const mem = try gpa.alloc(u8, base.unit.memory);
        @memset(mem, 0);
        programs[i] = .{ .module = m, .debug = &m.debug, .index = i, .host = undefined, .mem = mem };
        const p = &programs[i].?;
        p.host = .{ .engine = p, .client = client, .args = args };
        return p;
    }

    pub fn close(p: *Program) void {
        for ([_]*Module{ &base, p.module }) |m| if (m.in_place == p) {
            m.in_place = null;
        };
        gpa.free(p.mem);
        p.host.deinit();
        @memset(&aside[p.index], 0);
        programs[p.index] = null;
    }

    /// Calls what the program gave to be called; the exit status.
    pub fn again(p: *Program) !i32 {
        return p.enter(.again);
    }

    // Puts what is its own where the code has it.
    fn place(p: *Program) !void {
        try base.place(p, 0);
        try p.module.place(p, base.vars.len);
        p.began = true;
        common.raisin_mem = p.mem.ptr;
        now = p;
    }

    fn enter(p: *Program, comptime what: enum { begin, again }) !i32 {
        if (p.module.active) return error.Busy;
        const before = now;
        try p.place();
        p.module.init();
        p.top = @frameAddress();
        p.module.active = true;
        const S = struct {
            fn go(c: *anyopaque) callconv(.c) c_int {
                const x: *Program = @ptrCast(@alignCast(c));
                if (what == .begin) {
                    x.module.unit.main.?();
                } else (if (x.host.client.keeps == .entry) base.unit.test_call0 else base.unit.reactive_call0).?(x.host.kept_call.?);
                return 0;
            }
        };
        const threw = common.raisin_guard(p, &S.go) != 0;
        p.module.active = false;
        now = null;
        if (before) |x| try x.place(); // (it called the host, which called this)
        if (!threw) return 0;
        return switch (p.passing) {
            .raised => |r| p.host.report(r),
            .trap => |t| p.host.reportTrap(t.why, t.stack),
            .thrown => p.host.reportTrap("an exception that nothing caught", &.{}),
        };
    }

    // ---- for host.zig

    pub fn memory(p: *Program) []u8 {
        return p.mem;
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
        const names = try a.alloc([]const u8, @intCast(base.unit.callname_count.?()));
        for (names, 0..) |*out, i| out.* = try a.dupe(u8, p.memory()[0..@intCast(base.unit.callname_get.?(@intCast(i)))]);
        return names;
    }

    pub fn hold(_: *Program, f: Ref) Ref {
        return f; // (host.zig keeps it in the Program, where the collector finds it, and so doesn't move it)
    }

    pub fn call(p: *Program, comptime name: []const u8, f: Ref) host.Stop!?*const host.Raised {
        const g = @field(base.unit, name).?;
        const Call = struct {
            g: *const fn (usize) callconv(.c) void,
            f: usize,
            fn go(c: *anyopaque) callconv(.c) c_int {
                const x: *const @This() = @ptrCast(@alignCast(c));
                x.g(x.f);
                return 0;
            }
        };
        var x = Call{ .g = g, .f = f };
        if (common.raisin_guard(&x, &Call.go) == 0) return null;
        if (p.passing == .raised and host.caught(p.passing.raised)) return p.passing.raised;
        return error.Passing;
    }

    pub fn matches(p: *Program, _: []const u8, _: []const u8) host.Stop!bool {
        return p.host.broken("no regular expressions in native programs"); // (only starlark-go's tests ask)
    }
};

/// Which calls of the program's are at which addresses: what trace.zig asks.
/// Each of a stack's is the index of the mark after it, with BASE added if it is one of the
/// base's; so are the functions of that.
const Debug = struct {
    own: *Marks,
    base: *Marks,
    files: []const []const u8 = &.{},
    builtins: []const []const u8 = &.{},
    pos: []wasm.Pos = &.{},

    const BASE = 1 << 31;

    fn read(d: *Debug) void {
        d.own.read();
        d.base.read();
        d.files = d.own.files;
        d.builtins = d.own.builtins;
        d.pos = d.own.pos;
    }

    fn at(d: *const Debug, address: usize) ?u32 {
        return d.own.at(address) orelse if (d.base.at(address)) |i| i | BASE else null;
    }
    pub fn indexAt(d: *const Debug, i: usize) usize {
        return if (i & BASE != 0) d.base.marks[i - BASE].func | BASE else d.own.marks[i].func;
    }
    pub fn func(d: *const Debug, index: usize) wasm.Func {
        const funcs = if (index & BASE != 0) d.base.funcs else d.own.funcs;
        return if (index % BASE < funcs.len) funcs[index % BASE] else .{};
    }
    /// (For the program's own functions: none of the base's has a place that is shown.)
    pub fn tagAt(d: *const Debug, _: usize, i: usize, _: ?usize) ?usize {
        const tag = d.own.marks[i].tag;
        return if (tag == 0) null else tag - 1;
    }
};

/// A unit's part of that.
const Marks = struct {
    unit: *const common.Unit,
    marks: []Place = &.{}, // by address
    ready: bool = false,
    files: []const []const u8 = &.{},
    builtins: []const []const u8 = &.{},
    funcs: []wasm.Func = &.{},
    pos: []wasm.Pos = &.{},
    all: std.ArrayList(Place) = .empty, // (of a quick unit: those that were asked about)
    found: std.AutoHashMapUnmanaged(usize, u32) = .empty,

    const Place = struct { address: usize, func: u32, tag: u32 };

    // Read when it is first needed: most programs have no errors.
    fn read(d: *Marks) void {
        if (d.ready) return;
        d.ready = true;
        var w = wasm.Debug{ .bytes = "", .ends = &.{} };
        w.names(gpa, d.unit.debug.all()) catch return;
        w.places(gpa, d.unit.pos.all()) catch return;
        d.files = w.files;
        d.builtins = w.builtins;
        d.funcs = w.funcs;
        d.pos = w.pos;
        if (d.unit.frames > 0) return;
        const from: [*]const common.Mark = @ptrCast(d.unit.marks);
        const all = from[0 .. (@intFromPtr(d.unit.marks_end) - @intFromPtr(from)) / @sizeOf(common.Mark)];
        d.marks = gpa.alloc(Place, all.len) catch return;
        for (d.marks, all) |*p, *m| p.* = .{ .address = m.address(), .func = m.func, .tag = m.tag };
        std.mem.sortUnstable(Place, d.marks, {}, struct {
            fn less(_: void, x: Place, y: Place) bool {
                // (at one address: the end of a call, and the beginning of the next)
                return x.address < y.address or (x.address == y.address and x.func != common.BEFORE and y.func == common.BEFORE);
            }
        }.less);
    }

    // A quick unit's: two instructions that do nothing are after each call, soon, cmpl $NUMBER, %esp, whose
    // numbers are the function's and the place's in it (lib/zig.ray's _quick_source).
    fn quick(d: *Marks, address: usize) ?u32 {
        if (d.found.get(address)) |i| return i;
        const code: [*]const u8 = @ptrFromInt(address);
        // (a call that isn't followed by those is another's: the next function begins, or this one ends)
        const n: usize = for (0..64) |i| {
            if (std.mem.eql(u8, code[i..][0..2], "\x81\xfc") and std.mem.eql(u8, code[i + 6 ..][0..2], "\x81\xfc")) break i;
            if (std.mem.eql(u8, code[i..][0..4], "\x55\x48\x8b\xec") or std.mem.eql(u8, code[i..][0..4], "\x55\x48\x89\xe5")) return null;
        } else return null;
        const id = std.mem.readInt(u32, code[n + 2 ..][0..4], .little);
        const tag = std.mem.readInt(u32, code[n + 8 ..][0..4], .little);
        const frames: [*]const [3]u32 = @ptrCast(d.unit.marks);
        for (frames[0 .. d.unit.frames / 3]) |f| if (f[0] == id) {
            const i: u32 = @intCast(d.all.items.len);
            d.all.append(gpa, .{ .address = address, .func = f[1], .tag = if (tag == 2 << 20) 0 else tag + f[2] - (1 << 20) }) catch return null;
            d.marks = d.all.items;
            d.found.put(gpa, address, i) catch return null;
            return i;
        };
        return null;
    }

    fn at(d: *Marks, address: usize) ?u32 {
        if (d.unit.frames > 0) return d.quick(address);
        var lo: usize = 0;
        var hi = d.marks.len;
        while (lo < hi) { // the first at or after it
            const mid = (lo + hi) / 2;
            if (d.marks[mid].address < address) lo = mid + 1 else hi = mid;
        }
        if (lo == 0 or lo == d.marks.len or d.marks[lo].func == common.BEFORE or d.marks[lo - 1].func != common.BEFORE) return null;
        return @intCast(lo);
    }
};

// ---- what stops a program

export fn raisin_trapped(t: common.Trap) callconv(.c) noreturn {
    @branchHint(.cold);
    fault(t.why(), null, @frameAddress());
}

fn fault(why: []const u8, at: ?usize, fp: usize) noreturn {
    const all = now.?.walk(gpa, 200000, at, fp) catch &.{};
    now.?.passing = .{ .trap = .{ .why = why, .stack = all } };
    common.unwind();
}

export fn raisin_uncaught() callconv(.c) noreturn {
    now.?.passing = .{ .thrown = common.raisin_thrown };
    common.unwind();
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
    const deep = at < bottom -| (STACK - (4 << 20)) and at > bottom -| (STACK + (4 << 20));
    fault(if (deep) "Maximum call stack size exceeded" else common.Trap.why(.null), pc, fp);
}

// ---- the host functions, as the program calls them

fn result(comptime T: type) type {
    return if (@typeInfo(T) == .error_union) @typeInfo(T).error_union.payload else T;
}

fn done(got: anytype) result(@TypeOf(got)) {
    if (@typeInfo(@TypeOf(got)) != .error_union) return got;
    return got catch |e| {
        switch (@as(anyerror, e)) {
            error.Passing => if (now.?.passing == .thrown) common.throw(now.?.passing.thrown),
            error.Raised => now.?.passing = .{ .raised = now.?.host.raised },
            else => {
                _ = @intFromError(now.?.host.broken(@errorName(e)));
                now.?.passing = .{ .raised = now.?.host.raised };
            },
        }
        common.unwind();
    };
}

fn wrapped(comptime name: []const u8) Wrapped(name) {
    const f = @field(Host, name);
    const P = @typeInfo(@TypeOf(f)).@"fn".param_types;
    const R = result(@typeInfo(@TypeOf(f)).@"fn".return_type.?);
    return switch (P.len) {
        1 => struct {
            fn go() callconv(.c) R {
                return done(f(&now.?.host));
            }
        }.go,
        2 => struct {
            fn go(a: P[1].?) callconv(.c) R {
                return done(f(&now.?.host, a));
            }
        }.go,
        3 => struct {
            fn go(a: P[1].?, b: P[2].?) callconv(.c) R {
                return done(f(&now.?.host, a, b));
            }
        }.go,
        4 => struct {
            fn go(a: P[1].?, b: P[2].?, c: P[3].?) callconv(.c) R {
                return done(f(&now.?.host, a, b, c));
            }
        }.go,
        5 => struct {
            fn go(a: P[1].?, b: P[2].?, c: P[3].?, d: P[4].?) callconv(.c) R {
                return done(f(&now.?.host, a, b, c, d));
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

comptime {
    for (@typeInfo(imports).@"struct".decl_names) |name| @export(&@field(imports, name), .{ .name = "raisin_h_" ++ name });
}

// ---- native/common.zig's exceptions
comptime {
    asm (
        \\.text
        \\.globl raisin_try
        \\raisin_try:
        \\ pushq %rbp
        \\ movq %rsp, %rbp
        \\ pushq %rbx
        \\ pushq %r12
        \\ pushq %r13
        \\ pushq %r14
        \\ pushq %r15
        \\ pushq raisin_handler(%rip)
        \\ movq %rsp, raisin_handler(%rip)
        \\ callq *%rsi
        \\1: popq raisin_handler(%rip)
        \\ popq %r15
        \\ popq %r14
        \\ popq %r13
        \\ popq %r12
        \\ popq %rbx
        \\ popq %rbp
        \\ retq
        \\.globl raisin_throw
        \\raisin_throw:
        \\ movq raisin_handler(%rip), %rsp
        \\ movl $-1, %eax
        \\ jmp 1b
        \\.globl raisin_guard
        \\raisin_guard:
        \\ pushq %rbp
        \\ movq %rsp, %rbp
        \\ pushq %rbx
        \\ pushq %r12
        \\ pushq %r13
        \\ pushq %r14
        \\ pushq %r15
        \\ pushq raisin_handler(%rip)
        \\ pushq raisin_guarded(%rip)
        \\ subq $8, %rsp
        \\ movq %rsp, raisin_guarded(%rip)
        \\ callq *%rsi
        \\2: addq $8, %rsp
        \\ popq raisin_guarded(%rip)
        \\ popq raisin_handler(%rip)
        \\ popq %r15
        \\ popq %r14
        \\ popq %r13
        \\ popq %r12
        \\ popq %rbx
        \\ popq %rbp
        \\ retq
        \\.globl raisin_unwind
        \\raisin_unwind:
        \\ movq raisin_guarded(%rip), %rsp
        \\ movl $-1, %eax
        \\ jmp 2b
    );
}
