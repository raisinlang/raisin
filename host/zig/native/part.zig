//! One of the parts that a unit (common.zig) is compiled in.
// (std keeps room for a signal's stack for each thread in each object file: 7 MB in all)
pub const std_options: @import("std").Options = .{ .signal_stack_size = null };

comptime {
    _ = @import("rt");
    _ = @import("prog");
}
