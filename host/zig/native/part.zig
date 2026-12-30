//! One of the parts that a program is compiled in, other than the first,
//! which has the host (../native_main.zig).
comptime {
    _ = @import("prog");
}
