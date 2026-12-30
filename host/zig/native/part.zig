//! One of the parts that a unit (common.zig) is compiled in.
comptime {
    _ = @import("rt");
    _ = @import("prog");
}
