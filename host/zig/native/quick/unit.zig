//! A program as Zig's own compiler gets it, which stays (lib/zig.ray's _quick_source): what the host knows of it.
const prog = @import("prog");
const common = @import("rt").common;

// (the host has main; none of std's start)
pub const _start = {};
pub const std_options: @import("std").Options = .{ .signal_stack_size = null };

fn init() callconv(.c) void {
    prog.init();
}
var none: [1]u8 = .{0};

export const raisin_unit_main: common.Unit = .{
    .init = &init,
    .main = @ptrCast(&prog.main),
    .test_call0 = null,
    .reactive_call0 = null,
    .callname_count = null,
    .callname_get = null,
    .memory = 0,
    .debug = .of(prog.raisin_debug),
    .pos = .of(prog.raisin_pos),
    .types = null,
    .marks = @ptrCast(@alignCast(&prog.frames)),
    .marks_end = @ptrCast(@alignCast(&prog.frames)),
    .frames = prog.frames.len,
    .vars = &none,
    .vars_end = &none,
};
