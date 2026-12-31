//! What a quick unit has compiled by LLVM, once: the base's functions by name (lib/zig.ray's _quick_base),
//! and what of ../rt.zig is slow in unoptimized code.
const rt = @import("rt");
comptime {
    _ = @import("names");
}
export fn rq_struct(id: u32, size: usize, atomic: bool) usize {
    const p = rt.allocate(size, atomic);
    rt.st(u32, p, 0, id);
    return p;
}
export fn rq_array(size: usize, id: u32, n: i32, atomic: bool) usize {
    const un: usize = @as(u32, @bitCast(n));
    if (un > 1 << 30) rt.trap(.length);
    const p = rt.allocate((8 + un * size + 15) & ~@as(usize, 15), atomic);
    rt.st(u32, p, 0, id);
    rt.st(i32, p, 4, n);
    return p;
}
export fn rq_array_ref(id: u32, n: i32, v: usize) usize {
    const p = rq_array(8, id, n, false);
    @memset(@as([*]usize, @ptrFromInt(p + 8))[0..@as(u32, @bitCast(n))], v);
    return p;
}
export fn rq_array_data(size: usize, id: u32, d: [*]const u8, len: usize, s: i32, n: i32) usize {
    const b = @as(usize, @as(u32, @bitCast(n))) * size;
    const o: usize = @as(u32, @bitCast(s));
    if (o + b > len) rt.trap(.bounds);
    const p = rq_array(size, id, n, true);
    @memcpy(@as([*]u8, @ptrFromInt(p + 8))[0..b], d[o..][0..b]);
    return p;
}
export fn rq_stored(p: usize, off: usize, v: usize, n: usize) void {
    rt.stored(p, off, v, n);
}
export fn rq_set(a: usize, i: i32, v: usize) void {
    rt.set(usize, a, i, v);
}
export fn rq_get(a: usize, i: i32) usize {
    return rt.get(usize, a, i);
}
export fn rq_copy(d: usize, di: i32, s: usize, si: i32, n: i32) void {
    rt.copy(usize, d, di, s, si, n);
}
export fn rq_fill(d: usize, di: i32, v: usize, n: i32) void {
    rt.fill(usize, d, di, v, n);
}
