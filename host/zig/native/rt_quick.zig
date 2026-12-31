//! rt.zig for a quick unit: what is slow in unoptimized code is in quick/objects.zig.
const std = @import("std");
pub const common = @import("common.zig");

pub noinline fn trap(t: common.Trap) noreturn {
    @branchHint(.cold);
    common.raisin_trapped(t);
}

pub inline fn never() bool {
    return false;
}

// ---- objects: a type's number (u32), then fields; arrays: number, length, elements at 8.
// The numbers are the same in all units: the base has all types that there are.
pub inline fn ld(comptime T: type, p: usize, off: usize) T {
    return @as(*const T, @ptrFromInt(p + off)).*;
}
pub inline fn st(comptime T: type, p: usize, off: usize, v: T) void {
    @as(*T, @ptrFromInt(p + off)).* = v;
}
/// Where a function is that is in each part (it is one), or in one (it is where that is).
pub inline fn where(comptime f: anytype) usize {
    return @intFromPtr(if (@typeInfo(@TypeOf(f)) == .pointer) f else &f);
}
pub inline fn func(comptime F: type, p: usize) *const F {
    return @ptrFromInt(p);
}
extern fn rq_struct(u32, usize, bool) usize;
extern fn rq_array(usize, u32, i32, bool) usize;
extern fn rq_array_ref(u32, i32, usize) usize;
extern fn rq_array_data(usize, u32, [*]const u8, usize, i32, i32) usize;
extern fn rq_stored(usize, usize, usize, usize) void;
extern fn rq_set(usize, i32, usize) void;
extern fn rq_get(usize, i32) usize;
extern fn rq_copy(usize, i32, usize, i32, i32) void;
extern fn rq_fill(usize, i32, usize, i32) void;
pub const newStruct = rq_struct;
pub inline fn stRef(p: usize, off: usize, v: usize, n: usize) void {
    st(usize, p, off, v);
    rq_stored(p, off, v, n);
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
pub inline fn isT(p: usize, lo: u32, hi: u32, maybe31: bool) bool {
    if (p == 0) return false;
    if (maybe31 and p & 1 != 0) return false;
    const h = ld(u32, p, 0);
    return if (lo == hi) h == lo else h -% (lo) <= hi - lo;
}

// ---- making them
pub inline fn newArray(comptime E: type, id: u32, n: i32, atomic: bool) usize {
    return rq_array(@sizeOf(E), id, n, atomic);
}
inline fn items(comptime E: type, p: usize) [*]E {
    return @ptrFromInt(p + 8);
}
pub fn newArrayZero(comptime E: type, id: u32, n: i32, atomic: bool) usize {
    const p = newArray(E, id, n, atomic);
    return p; // (it is zeros already)
}
pub fn newArrayOf(comptime E: type, id: u32, n: i32, atomic: bool, v: E) usize {
    if (E == usize) return rq_array_ref(id, n, v);
    const p = newArray(E, id, n, atomic);
    @memset(items(E, p)[0..@as(u32, @bitCast(n))], v);
    return p;
}
pub inline fn newArrayData(comptime E: type, id: u32, d: []const u8, s: i32, n: i32) usize {
    return rq_array_data(@sizeOf(E), id, d.ptr, d.len, s, n);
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
    if (E == usize) return rq_get(a, i);
    return items(E, a)[check(a, i)];
}
pub inline fn get8(a: usize, i: i32) i32 {
    return items(u8, a)[check(a, i)];
}
pub inline fn set(comptime E: type, a: usize, i: i32, v: E) void {
    if (E == usize) return rq_set(a, i, v);
    items(E, a)[check(a, i)] = v;
}
fn span(a: usize, i: i32, n: i32) void {
    if (@as(u64, @as(u32, @bitCast(i))) + @as(u32, @bitCast(n)) > ld(u32, a, 4)) trap(.bounds);
}
pub fn copy(comptime E: type, d: usize, di: i32, s: usize, si: i32, n: i32) void {
    if (E == usize) return rq_copy(d, di, s, si, n);
    span(d, di, n);
    span(s, si, n);
    const k: usize = @intCast(n);
    @memmove(items(E, d)[@intCast(di)..][0..k], items(E, s)[@intCast(si)..][0..k]);
}
pub fn fill(comptime E: type, d: usize, di: i32, v: E, n: i32) void {
    if (E == usize) return rq_fill(d, di, v, n);
    span(d, di, n);
    @memset(items(E, d)[@intCast(di)..][0..@intCast(n)], v);
}

// ---- linear memory (a buffer for the host)
inline fn at(a: i32, off: usize, comptime n: usize) [*]u8 {
    const x = @as(usize, @as(u32, @bitCast(a))) + off;
    if (x + n > common.raisin_mem_len) trap(.memory);
    return common.raisin_mem + x;
}
inline fn mld(comptime T: type, a: i32, off: usize) T {
    return @as(*align(1) const T, @ptrCast(at(a, off, @sizeOf(T)))).*;
}
inline fn mst(comptime T: type, a: i32, off: usize, v: T) void {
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
