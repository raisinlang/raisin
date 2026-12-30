//! A server built by "raisin build --serve": as native_main.zig, but its command line is serve.zig's.
pub const native = true;
pub const serves = true;

pub const std_options: @import("std").Options = .{ .signal_stack_size = null }; // (engine_native.zig has its own)

comptime {
    _ = @import("native_main.zig");
}
