//! What programs translated by lib/zig.ray use: objects and their collector
//! (Whippet), exceptions, the memory that the host shares, arithmetic.
const std = @import("std");
const prog = @import("prog");
const opt = @import("opt");
const common = @import("common.zig");

// A native program has more than one of Raisin's: the one it is built from, and
// the journal's. Each is a unit, by name (opt.unit), and compiled in opt.count
// parts, at the same time (lib/zig.ray). Part 0 has what its parts share.
pub const part = opt.part;

/// Does this part have the functions of slot (0-31)?
pub fn mine(comptime slot: comptime_int) bool {
    return slot * opt.count / 32 == part;
}

/// f, or where another part has it.
pub fn piece(comptime slot: comptime_int, comptime name: []const u8, comptime f: anytype) *const @TypeOf(f) {
    return if (mine(slot)) &f else @extern(*const @TypeOf(f), .{ .name = opt.unit ++ "_" ++ name });
}

/// Of a function in one part: f, for the others.
pub fn publish(comptime slot: comptime_int, comptime name: []const u8, comptime f: anytype) void {
    if (mine(slot)) @export(f, .{ .name = opt.unit ++ "_" ++ name });
}

/// A variable that is one in all parts. A unit's are next to each other, so that
/// the host can put others in their place (../engine_native.zig).
pub fn shared(comptime T: type, comptime name: []const u8, comptime start: T) *T {
    const full = opt.unit ++ "_" ++ name;
    if (part != 0) return @extern(*T, .{ .name = full });
    const S = struct {
        const which = name; // (without it, all of one type would be one)
        var v: T linksection("raisin_vars_" ++ opt.unit) = start;
    };
    @export(&S.v, .{ .name = full });
    return &S.v;
}

pub noinline fn trap(t: common.Trap) noreturn {
    @branchHint(.cold);
    common.raisin_trapped(t);
}

// What the host knows of this unit.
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
fn has(comptime name: []const u8) bool {
    return @hasDecl(prog.exports, name);
}
fn init() callconv(.c) void {
    prog.init();
}
comptime {
    if (part == 0) {
        const end = opt.unit;
        @export(&own_mem, .{ .name = end ++ "_mem" });
        @export(&common.Unit{
            .init = &init,
            .main = &exported("main").none,
            .test_call0 = if (has("test_call0")) &exported("test_call0").one else null,
            .reactive_call0 = if (has("reactive_call0")) &exported("reactive_call0").one else null,
            .callname_count = if (has("callname_count")) &exported("callname_count").count else null,
            .callname_get = if (has("callname_get")) &exported("callname_get").at else null,
            .mem = .of(&own_mem),
            .debug = .of(prog.raisin_debug),
            .pos = .of(prog.raisin_pos),
            .types = @ptrCast(&prog.types),
            .types_count = prog.types.len,
            .base = opt.base,
            .marks = @extern(*const common.Mark, .{ .name = "__start_raisin_marks_" ++ end }),
            .marks_end = @extern(*const common.Mark, .{ .name = "__stop_raisin_marks_" ++ end }),
            .vars = @extern([*]u8, .{ .name = "__start_raisin_vars_" ++ end }),
            .vars_end = @extern([*]u8, .{ .name = "__stop_raisin_vars_" ++ end }),
        }, .{ .name = "raisin_unit_" ++ end });
        if (@import("builtin").cpu.arch != .x86_64) @compileError("native programs are for x86-64 yet");
        if (prog.types.len > common.TYPES) @compileError("too many types");
    }
}

/// False, but LLVM doesn't know.
pub inline fn never() bool {
    return asm (""
        : [ret] "={eax}" (-> u32),
        : [zero] "{eax}" (@as(u32, 0)),
    ) != 0;
}

// ---- where the program's calls are: common.zig's marks. A mark is assembly that
// puts nothing in the code. (lib/zig.ray writes those after a call out: joining
// texts for each takes too long)
pub inline fn before() void {
    asm volatile ("661: .pushsection raisin_marks_" ++ opt.unit ++ ",\"aR\",@progbits\n .long 661b - ., 0xffffffff, 0\n .popsection");
}

// ---- objects: a type's number (u32), then fields; arrays: number, length, elements at 8.
// The collector is one for all units, so each unit's numbers begin at its own (opt.base).
pub inline fn ld(comptime T: type, p: usize, comptime off: usize) T {
    return @as(*const T, @ptrFromInt(p + off)).*;
}
pub inline fn st(comptime T: type, p: usize, comptime off: usize, v: T) void {
    @as(*T, @ptrFromInt(p + off)).* = v;
}
pub inline fn func(comptime F: type, p: usize) *const F {
    return @ptrFromInt(p);
}
extern fn gc_allocate_slow(mut: [*]usize, n: usize, kind: c_int) ?*anyopaque;
extern fn gc_write_barrier_slow(mut: [*]usize, obj: usize, n: usize, edge: usize, v: usize) void;
const SLAB = 4 << 20;
const LARGE = 8192;
/// Is p, of n bytes, from before the last collection? (mmc-attrs.h, gc-barrier.h)
inline fn isOld(p: usize, n: usize) bool {
    if (n > LARGE) return true;
    return @as(*const u8, @ptrFromInt((p & ~@as(usize, SLAB - 1)) + (p & (SLAB - 1)) / 16)).* & 7 != 1;
}
/// v was stored at e, in p, which is old: the collector is told, once.
noinline fn oldStored(p: usize, n: usize, e: usize, v: usize) void {
    if (v == 0 or v & 1 != 0) return;
    if (n <= LARGE) {
        const f = (e & (SLAB - 1)) / 8;
        const b = @as(*const u8, @ptrFromInt((e & ~@as(usize, SLAB - 1)) + f / 2)).*;
        if (b & (@as(u8, 64) << @intCast(f % 2)) != 0) return;
    }
    gc_write_barrier_slow(common.raisin_mut, p, n, e, v);
}
inline fn alloc(n: usize, comptime atomic: bool) usize {
    const kind: c_int = if (atomic) 1 else 0;
    if (n > LARGE) return allocSlow(n, kind);
    const p = common.raisin_mut[0];
    if (p + n > common.raisin_mut[1]) return allocSlow(n, kind);
    common.raisin_mut[0] = p + n;
    const t: [*]u8 = @ptrFromInt((p & ~@as(usize, SLAB - 1)) + (p & (SLAB - 1)) / 16);
    const young: u8 = if (atomic) 1 | 8 else 1;
    if (n == 16) {
        t[0] = young | 32;
    } else {
        t[0] = young;
        t[n / 16 - 1] = 32;
    }
    return p;
}
noinline fn allocSlow(n: usize, kind: c_int) usize {
    @branchHint(.cold);
    return @intFromPtr(gc_allocate_slow(common.raisin_mut, n, kind) orelse noRoom());
}
pub inline fn stRef(p: usize, comptime off: usize, v: usize, comptime n: usize) void {
    st(usize, p, off, v);
    if (isOld(p, n)) oldStored(p, n, p + off, v);
}
fn storedMany(p: usize, n: usize, a: usize) void {
    const z = 8 + @as(usize, ld(u32, a, 4)) * 8;
    if (!isOld(a, z)) return;
    var e = p;
    while (e < p + n) : (e += 8) oldStored(a, z, e, ld(usize, e, 0));
}
fn noRoom() noreturn {
    @panic("no memory left");
}
pub inline fn len(p: usize) i32 {
    return ld(i32, p, 4);
}
pub inline fn ref31(v: i32) usize {
    return (@as(u32, @bitCast(v)) << 1) | 1;
}
pub inline fn i31s(p: usize) i32 {
    return @as(i32, @bitCast(@as(u32, @truncate(p)))) >> 1;
}
pub inline fn i31u(p: usize) i32 {
    return @bitCast(@as(u32, @truncate(p)) >> 1);
}
pub inline fn isI31(p: usize) bool {
    return p & 1 != 0;
}
pub inline fn isT(p: usize, comptime lo: u32, comptime hi: u32, comptime maybe31: bool) bool {
    if (p == 0) return false;
    if (maybe31 and p & 1 != 0) return false;
    const h = ld(u32, p, 0);
    return if (lo == hi) h == lo + 2 * opt.base else h -% (lo + 2 * opt.base) <= hi - lo;
}

// ---- making them
pub inline fn newStruct(comptime id: u32, comptime size: usize, comptime atomic: bool) usize {
    const p = alloc(size, atomic);
    st(u32, p, 0, id + 2 * opt.base);
    return p;
}
pub inline fn newArray(comptime E: type, comptime id: u32, n: i32, comptime atomic: bool) usize {
    const un: usize = @as(u32, @bitCast(n));
    if (un > 1 << 30) trap(.length);
    const p = alloc((8 + un * @sizeOf(E) + 15) & ~@as(usize, 15), atomic);
    st(u32, p, 0, id + 2 * opt.base);
    st(i32, p, 4, n);
    return p;
}
inline fn items(comptime E: type, p: usize) [*]E {
    return @ptrFromInt(p + 8);
}
pub fn newArrayZero(comptime E: type, comptime id: u32, n: i32, comptime atomic: bool) usize {
    const p = newArray(E, id, n, atomic);
    return p; // (it is zeros already)
}
pub fn newArrayOf(comptime E: type, comptime id: u32, n: i32, comptime atomic: bool, v: E) usize {
    const p = newArray(E, id, n, atomic);
    @memset(items(E, p)[0..@as(u32, @bitCast(n))], v);
    return p;
}
pub fn newArrayData(comptime E: type, comptime id: u32, d: []const u8, s: i32, n: i32) usize {
    const b = @as(usize, @as(u32, @bitCast(n))) * @sizeOf(E);
    const o: usize = @as(u32, @bitCast(s));
    if (o + b > d.len) trap(.bounds);
    const p = newArray(E, id, n, true);
    @memcpy(@as([*]u8, @ptrFromInt(p + 8))[0..b], d[o..][0..b]);
    return p;
}
pub inline fn low(v: i32) u8 {
    return @truncate(@as(u32, @bitCast(v)));
}
inline fn check(a: usize, i: i32) usize {
    const u: u32 = @bitCast(i);
    if (u >= ld(u32, a, 4)) trap(.bounds);
    return u;
}
pub inline fn get(comptime E: type, a: usize, i: i32) E {
    return items(E, a)[check(a, i)];
}
pub inline fn get8(a: usize, i: i32) i32 {
    return items(u8, a)[check(a, i)];
}
pub inline fn set(comptime E: type, a: usize, i: i32, v: E) void {
    const k = check(a, i);
    items(E, a)[k] = v;
    if (E == usize) {
        const z = 8 + @as(usize, ld(u32, a, 4)) * 8;
        if (isOld(a, z)) oldStored(a, z, a + 8 + k * 8, v);
    }
}
inline fn span(a: usize, i: i32, n: i32) void {
    if (@as(u64, @as(u32, @bitCast(i))) + @as(u32, @bitCast(n)) > ld(u32, a, 4)) trap(.bounds);
}
pub fn copy(comptime E: type, d: usize, di: i32, s: usize, si: i32, n: i32) void {
    span(d, di, n);
    span(s, si, n);
    const k: usize = @intCast(n);
    @memmove(items(E, d)[@intCast(di)..][0..k], items(E, s)[@intCast(si)..][0..k]);
    if (E == usize) storedMany(d + 8 + @as(usize, @intCast(di)) * 8, k * 8, d);
}
pub fn fill(comptime E: type, d: usize, di: i32, v: E, n: i32) void {
    span(d, di, n);
    @memset(items(E, d)[@intCast(di)..][0..@intCast(n)], v);
    if (E == usize) storedMany(d + 8 + @as(usize, @intCast(di)) * 8, @as(usize, @intCast(n)) * 8, d);
}

// ---- linear memory (a buffer for the host)
pub const mem = if (part == 0) &own_mem else @extern(*[prog.memory]u8, .{ .name = opt.unit ++ "_mem" });
var own_mem: [prog.memory]u8 = @splat(0);
inline fn at(a: i32, comptime off: usize, comptime n: usize) [*]u8 {
    const x = @as(usize, @as(u32, @bitCast(a))) + off;
    if (x + n > mem.len) trap(.memory);
    return mem[x..].ptr;
}
inline fn mld(comptime T: type, a: i32, comptime off: usize) T {
    return @as(*align(1) const T, @ptrCast(at(a, off, @sizeOf(T)))).*;
}
inline fn mst(comptime T: type, a: i32, comptime off: usize, v: T) void {
    @as(*align(1) T, @ptrCast(at(a, off, @sizeOf(T)))).* = v;
}
pub fn load_i32(a: i32, comptime o: usize) i32 {
    return mld(i32, a, o);
}
pub fn load_i64(a: i32, comptime o: usize) i64 {
    return mld(i64, a, o);
}
pub fn load_f64(a: i32, comptime o: usize) f64 {
    return mld(f64, a, o);
}
pub inline fn load8_u_i32(a: i32, comptime o: usize) i32 {
    return mld(u8, a, o);
}
pub fn store_i32(a: i32, comptime o: usize, v: i32) void {
    mst(i32, a, o, v);
}
pub fn store_i64(a: i32, comptime o: usize, v: i64) void {
    mst(i64, a, o, v);
}
pub fn store_f64(a: i32, comptime o: usize, v: f64) void {
    mst(f64, a, o, v);
}
pub inline fn store8_i32(a: i32, comptime o: usize, v: i32) void {
    mst(u8, a, o, low(v));
}

// ---- exceptions (common.zig)
pub const raisin_try = common.raisin_try;
pub const thrown = &common.raisin_thrown;
pub fn throw(v: usize) noreturn {
    @branchHint(.cold);
    common.throw(v);
}

// ---- arithmetic
fn U(comptime T: type) type {
    return if (T == i32) u32 else u64;
}
pub inline fn shl(comptime T: type, a: T, b: T) T {
    return a << @truncate(@as(U(T), @bitCast(b)));
}
pub inline fn shr_s(comptime T: type, a: T, b: T) T {
    return a >> @truncate(@as(U(T), @bitCast(b)));
}
pub inline fn shr_u(comptime T: type, a: T, b: T) T {
    return @bitCast(@as(U(T), @bitCast(a)) >> @truncate(@as(U(T), @bitCast(b))));
}
pub inline fn div_s(comptime T: type, a: T, b: T) T {
    if (b == 0 or (b == -1 and a == std.math.minInt(T))) trap(.divide);
    return @divTrunc(a, b);
}
pub inline fn rem_s(comptime T: type, a: T, b: T) T {
    if (b == 0) trap(.divide);
    if (b == -1) return 0;
    return @rem(a, b);
}
pub inline fn div_u(comptime T: type, a: T, b: T) T {
    if (b == 0) trap(.divide);
    return @bitCast(@as(U(T), @bitCast(a)) / @as(U(T), @bitCast(b)));
}
pub inline fn rem_u(comptime T: type, a: T, b: T) T {
    if (b == 0) trap(.divide);
    return @bitCast(@as(U(T), @bitCast(a)) % @as(U(T), @bitCast(b)));
}
pub inline fn clz(comptime T: type, a: T) T {
    return @clz(a);
}
pub inline fn ctz(comptime T: type, a: T) T {
    return @ctz(a);
}
pub inline fn popcnt(comptime T: type, a: T) T {
    return @popCount(a);
}
pub inline fn abs(comptime T: type, a: T) T {
    return @abs(a);
}
pub inline fn neg(comptime T: type, a: T) T {
    return -a;
}
pub inline fn ceil(comptime T: type, a: T) T {
    return @ceil(a);
}
pub inline fn floor(comptime T: type, a: T) T {
    return @floor(a);
}
pub inline fn trunc(comptime T: type, a: T) T {
    return @trunc(a);
}
pub inline fn sqrt(comptime T: type, a: T) T {
    return @sqrt(a);
}
pub fn nearest(comptime T: type, a: T) T {
    if (!(@abs(a) < 4503599627370496.0)) return a;
    const r = @abs(a) + 4503599627370496.0 - 4503599627370496.0;
    return std.math.copysign(r, a);
}
pub fn min(comptime T: type, a: T, b: T) T {
    if (a != a or b != b) return std.math.nan(T);
    if (a == b) return if (std.math.signbit(a)) a else b;
    return if (a < b) a else b;
}
pub fn max(comptime T: type, a: T, b: T) T {
    if (a != a or b != b) return std.math.nan(T);
    if (a == b) return if (std.math.signbit(a)) b else a;
    return if (a > b) a else b;
}
pub fn copysign(comptime T: type, a: T, b: T) T {
    return std.math.copysign(a, b);
}
pub fn trunc_f64(a: f64) i64 {
    if (!(a >= -9223372036854775808.0 and a < 9223372036854775808.0)) trap(.convert);
    return @trunc(a);
}
