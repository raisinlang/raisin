//! What the host (../engine_native.zig) and the translated programs (rt.zig), which are
//! compiled apart, both know. The variables are whippet.c's.
pub const Trap = enum(c_int) {
    @"unreachable",
    null,
    cast,
    bounds,
    length,
    divide,
    convert,
    memory,

    /// In V8's words, for the same message.
    pub fn why(t: Trap) []const u8 {
        return switch (t) {
            .@"unreachable" => "unreachable",
            .null => "dereferencing a null pointer",
            .cast => "illegal cast",
            .bounds => "array element access out of bounds",
            .length => "requested new array is too large",
            .divide => "divide by zero",
            .convert => "float unrepresentable in integer range",
            .memory => "memory access out of bounds",
        };
    }
};

// ---- where a unit's calls are: a table that marks before and after
// them add to as it is compiled (lib/zig.ray), in no order. An address
// where a call returns to is that call's whose marks are next to it: nothing
// else is between those two.

pub const Mark = extern struct {
    at: i32, // from here to the code
    func: u32, // which function of the module's; BEFORE: the mark before a call
    tag: u32,

    pub fn address(m: *const Mark) usize {
        return @intFromPtr(m) +% @as(usize, @bitCast(@as(isize, m.at)));
    }
};
pub const BEFORE = 0xffffffff;

// ---- a unit: one translated program, as rt.zig tells the host

pub const Bytes = extern struct {
    ptr: [*]const u8,
    len: usize,

    pub fn of(b: []const u8) Bytes {
        return .{ .ptr = b.ptr, .len = b.len };
    }
    pub fn all(b: Bytes) []const u8 {
        return b.ptr[0..b.len];
    }
};

/// Of an object (raisin-embedder.h).
pub const Type = extern struct { size: u32, array: u32, refs: u64 };
/// The units that there can be, but for "base", which all have.
pub const UNITS = [_][]const u8{ "journal", "parts", "releases", "release", "serve", "cluster", "load", "main" };

/// The base's: test_call0 to memory, and types.
pub const Unit = extern struct {
    init: *const fn () callconv(.c) void,
    main: ?*const fn () callconv(.c) void,
    test_call0: ?*const fn (usize) callconv(.c) void,
    reactive_call0: ?*const fn (usize) callconv(.c) void,
    callname_count: ?*const fn () callconv(.c) i32,
    callname_get: ?*const fn (i32) callconv(.c) i32,
    memory: usize, // its size
    debug: Bytes,
    pos: Bytes,
    types: ?[*]const Type,
    marks: *const Mark,
    marks_end: *const Mark,
    frames: usize = 0, // how many numbers are at marks, if it is a quick unit's (quick/unit.zig), which has no marks
    vars: [*]u8,
    vars_end: [*]u8,
};

/// The host's: what a trap does, and an exception that nothing caught since the last guard.
pub extern fn raisin_trapped(Trap) callconv(.c) noreturn;
pub extern fn raisin_uncaught() callconv(.c) noreturn;

/// Whippet's handle for this thread: where it allocates next, and up to where.
pub extern var raisin_mut: [*]usize;

/// The memory of the program that runs, which it shares with the host.
pub extern var raisin_mem: [*]u8;
pub extern var raisin_mem_len: usize;

// ---- exceptions: raisin_try calls f(c) and gives what it returns, or -1 if
// it threw. raisin_guard does the same for the host's calls of a program: a
// stop (unwind) goes to the last of those, past any raisin_try. Entering costs
// some pushes; code that doesn't throw pays nothing.
pub extern fn raisin_try(c: *anyopaque, f: *const anyopaque) c_int;
pub extern fn raisin_guard(c: *anyopaque, f: *const anyopaque) c_int;
extern fn raisin_throw() noreturn;
extern fn raisin_unwind() noreturn;
extern var raisin_handler: usize;
extern var raisin_guarded: usize;
pub extern var raisin_thrown: usize;

pub fn throw(v: usize) noreturn {
    raisin_thrown = v;
    // (the stack grows down: a handler above the guard is from before it)
    if (raisin_handler == 0 or raisin_handler > raisin_guarded) raisin_uncaught();
    raisin_throw();
}
pub fn unwind() noreturn {
    raisin_unwind();
}
