
// ---- What a unit has of its own (native/own.zig). A native program has more than one
// program of Raisin's: the one it is built from, and the journal's. Each is a unit, and so
// is the base that they are compiled against (compiler/link.ray). name is the unit's. It is
// compiled in count parts, at the same time (lib/zig.ray), of which this is part;
// one that is count or more has nothing of the unit's (as the base is to the others).
// Part 0 has what the parts share.

/// Does this part have the functions of slot (0-31)?
pub fn mine(comptime slot: comptime_int) bool {
    return slot * count / 32 == part;
}

/// f, or where another part has it.
pub fn piece(comptime slot: comptime_int, comptime what: []const u8, comptime f: anytype) *const @TypeOf(f) {
    return if (mine(slot)) &f else @extern(*const @TypeOf(f), .{ .name = name ++ "_" ++ what });
}

/// Of a function in one part: f, for the others.
pub fn publish(comptime slot: comptime_int, comptime what: []const u8, comptime f: anytype) void {
    if (mine(slot)) @export(f, .{ .name = name ++ "_" ++ what });
}

/// A variable that is one in all parts, and another for each run of the unit's: these are next
/// to each other, so that the host can put others in their place (../engine_native.zig).
pub fn shared(comptime T: type, comptime what: []const u8, comptime start: T) *T {
    return variable(T, what, start, "raisin_vars_" ++ name);
}
/// ... or that is the same for each.
pub fn once(comptime T: type, comptime what: []const u8, comptime start: T) *T {
    return variable(T, what, start, "raisin_once_" ++ name);
}
fn variable(comptime T: type, comptime what: []const u8, comptime start: T, comptime section: []const u8) *T {
    const full = name ++ "_" ++ what;
    if (part != 0) return @extern(*T, .{ .name = full });
    const S = struct {
        const which = what; // (without it, all of one type would be one)
        var v: T linksection(section) = start;
    };
    @export(&S.v, .{ .name = full });
    return &S.v;
}

// Where the unit's calls are: common.zig's marks. A mark is assembly that
// puts nothing in the code. (lib/zig.ray writes those after a call out: joining
// texts for each takes too long)
pub inline fn before() void {
    asm volatile ("661: .pushsection raisin_marks_" ++ name ++ ",\"aR\",@progbits\n .long 661b - ., 0xffffffff, 0\n .popsection");
}
