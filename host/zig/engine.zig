//! What runs programs: V8, or in a program that "raisin build" made, native code.
pub const native = @hasDecl(@import("root"), "native");
pub const own = if (native) @import("engine_native.zig") else @import("engine_v8.zig");
/// Where raisin's own programs come from.
pub const Tools = if (native) own.Tools else @import("tools.zig").Tools;
