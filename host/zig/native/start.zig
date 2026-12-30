//! Where a native program starts. The rest of it is compiled at the same time as
//! its other parts (build.sh), and this, which is little, as they are linked.
const std = @import("std");

extern fn raisin_main(init: *const std.process.Init) void;

pub fn main(init: std.process.Init) void {
    raisin_main(&init);
}
