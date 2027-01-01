//! A program as Zig's own compiler gets it, which stays (lib/zig.ray's _quick_source): what the host knows of it.
const prog = @import("prog");
const common = @import("rt").common;

// (the host has main; none of std's start)
pub const _start = {};
pub const std_options: @import("std").Options = .{ .signal_stack_size = null };

fn init() callconv(.c) void {
    prog.init();
}
// (what is another for each run, which the host swaps when a unit runs twice at once: lib/zig.ray's vars)
const vars: [*]u8 = @ptrCast(&prog.vars);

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
    .vars = vars,
    .vars_end = vars + @sizeOf(@TypeOf(prog.vars)),
};
