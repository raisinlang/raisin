//! One of the parts that a unit (common.zig) is compiled in, and what the host knows of the unit.
const prog = @import("prog");
const own = @import("own");
const common = @import("rt").common;

// (std keeps room for a signal's stack for each thread in each object file: 7 MB in all)
pub const std_options: @import("std").Options = .{ .signal_stack_size = null };

fn exported(comptime name: []const u8) type {
    return struct {
        fn none() callconv(.c) void {
            @field(prog.exports, name)();
        }
        fn one(f: usize) callconv(.c) void {
            _ = @field(prog.exports, name)(f);
        }
        fn count() callconv(.c) i32 {
            return @field(prog.exports, name)();
        }
        fn at(i: i32) callconv(.c) i32 {
            return @field(prog.exports, name)(i);
        }
    };
}
fn init() callconv(.c) void {
    prog.init();
}
comptime {
    _ = prog;
    if (own.part == 0) {
        const base = @hasDecl(prog, "types"); // (has the runtime)
        @export(&common.Unit{
            .init = &init,
            .main = if (base) null else &exported("main").none,
            .test_call0 = if (base) &exported("test_call0").one else null,
            .reactive_call0 = if (base) &exported("reactive_call0").one else null,
            .callname_count = if (base) &exported("callname_count").count else null,
            .callname_get = if (base) &exported("callname_get").at else null,
            .memory = if (base) prog.memory else 0,
            .debug = .of(prog.raisin_debug),
            .pos = .of(prog.raisin_pos),
            .types = if (base) @ptrCast(&prog.types) else null,
            .marks = @extern(*const common.Mark, .{ .name = "__start_raisin_marks_" ++ own.name }),
            .marks_end = @extern(*const common.Mark, .{ .name = "__stop_raisin_marks_" ++ own.name }),
            .vars = @extern([*]u8, .{ .name = "__start_raisin_vars_" ++ own.name }),
            .vars_end = @extern([*]u8, .{ .name = "__stop_raisin_vars_" ++ own.name }),
        }, .{ .name = "raisin_unit_" ++ own.name });
        if (@import("builtin").cpu.arch != .x86_64) @compileError("native programs are for x86-64 yet");
    }
}
