//! What runs programs: V8, or in a program that "raisin build" made, native code.
pub const native = @hasDecl(@import("root"), "native");
pub const own = if (native) @import("engine_native.zig") else @import("engine_v8.zig");
/// Where raisin's own programs come from.
pub const Tools = if (native) own.Tools else @import("tools.zig").Tools;

/// ... with raisin's directory, root. (A native program has them in it.)
pub fn toolsOf(a: @import("std").mem.Allocator, root: []const u8) Tools {
    return if (native) .{ .a = a } else .{ .a = a, .root = root, .engine = own.Engine.init() };
}

pub fn rootOf(a: @import("std").mem.Allocator) ![]const u8 {
    return if (native) "" else @import("command.zig").root(a);
}
