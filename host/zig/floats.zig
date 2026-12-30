//! Floats as text and back (lib/runtime.ray's float_fmt and float_parse), as
//! Go's strconv has it, which starlark-go uses.
const std = @import("std");
const c = struct {
    extern fn snprintf(p: [*]u8, n: usize, f: [*:0]const u8, ...) c_int;
};

/// Room for any float: 'f' of the largest has 309 digits before the point.
pub const Buf = [400]u8;

/// conv 'g'/'G': the shortest digits that read back as x, with ".0" if it
/// would look like an int; 'e'/'E'/'f': 6 digits; 't'/'u': as the protobuf
/// text format writes doubles and floats.
pub fn format(buf: *Buf, x: f64, conv: u8) []const u8 {
    const proto = conv == 't' or conv == 'u';
    if (std.math.isNan(x)) return "nan";
    if (std.math.isInf(x)) return if (x < 0) "-inf" else if (proto) "inf" else "+inf";
    switch (conv) {
        // (C's are the exact value too, rounded to even)
        'f' => return buf[0..@intCast(c.snprintf(buf, buf.len, "%.6f", x))],
        'e' => return buf[0..@intCast(c.snprintf(buf, buf.len, "%.6e", x))],
        'E' => return buf[0..@intCast(c.snprintf(buf, buf.len, "%.6E", x))],
        else => {},
    }
    var w: std.Io.Writer = .fixed(buf);
    shortest(&w, x, conv) catch unreachable;
    const s = w.buffered();
    if (conv == 'G') for (s) |*b| {
        b.* = std.ascii.toUpper(b.*);
    };
    return s;
}

fn shortest(w: *std.Io.Writer, x: f64, conv: u8) !void {
    if (std.math.signbit(x)) try w.writeByte('-');
    const a = @abs(x);
    var digits: [24]u8 = undefined;
    var text: []const u8 = "0";
    var exp: i32 = 0; // a = d.ddd * 10**exp
    if (a != 0) {
        var room: [std.fmt.float.min_buffer_size]u8 = undefined;
        const s = if (conv == 'u')
            std.fmt.float.render(&room, @as(f32, @floatCast(a)), .{ .mode = .scientific }) catch unreachable
        else
            std.fmt.float.render(&room, a, .{ .mode = .scientific }) catch unreachable;
        const e = std.mem.indexOfScalar(u8, s, 'e').?;
        exp = std.fmt.parseInt(i32, s[e + 1 ..], 10) catch unreachable;
        var n: usize = 0;
        for (s[0..e]) |b| if (b != '.') {
            digits[n] = b;
            n += 1;
        };
        while (n > 1 and digits[n - 1] == '0') n -= 1;
        text = digits[0..n];
    }
    const n: i32 = @intCast(text.len);
    if (exp < -4 or exp >= 6) { // Go: %e when exp < -4 || exp >= 6 (shortest)
        try w.writeByte(text[0]);
        if (n > 1) try w.print(".{s}", .{text[1..]});
        try w.print("e{c}{d:0>2}", .{ @as(u8, if (exp < 0) '-' else '+'), @abs(exp) });
        return;
    }
    if (exp < 0) {
        try w.writeAll("0.");
        try w.splatByteAll('0', @intCast(-exp - 1));
        try w.writeAll(text);
        return;
    }
    const whole: usize = @intCast(exp + 1);
    if (n > exp + 1) {
        try w.print("{s}.{s}", .{ text[0..whole], text[whole..] });
        return;
    }
    try w.writeAll(text);
    try w.splatByteAll('0', whole - text.len);
    if (conv == 'g' or conv == 'G') try w.writeAll(".0");
}

pub const Parsed = struct { status: enum(i32) { ok = 0, syntax = 1, range = 2 }, value: f64 = 0 };

/// float(s) / float literals, as Go's strconv.ParseFloat.
pub fn parse(s: []const u8) Parsed {
    const negative = s.len > 0 and s[0] == '-';
    const body = if (s.len > 0 and (s[0] == '-' or s[0] == '+')) s[1..] else s;
    if (std.ascii.eqlIgnoreCase(body, "nan")) return .{ .status = .ok, .value = std.math.nan(f64) };
    if (std.ascii.eqlIgnoreCase(body, "inf") or std.ascii.eqlIgnoreCase(body, "infinity"))
        return .{ .status = .ok, .value = if (negative) -std.math.inf(f64) else std.math.inf(f64) };
    // digits (one _ between two of them is fine), a point, digits, an exponent
    var at: usize = 0;
    const before = digitsAt(body, &at) orelse return .{ .status = .syntax };
    var after: usize = 0;
    if (at < body.len and body[at] == '.') {
        at += 1;
        after = digitsAt(body, &at) orelse return .{ .status = .syntax };
    }
    if (before + after == 0) return .{ .status = .syntax };
    if (at < body.len and (body[at] == 'e' or body[at] == 'E')) {
        at += 1;
        if (at < body.len and (body[at] == '-' or body[at] == '+')) at += 1;
        const start = at;
        while (at < body.len and std.ascii.isDigit(body[at])) at += 1;
        if (at == start) return .{ .status = .syntax };
    }
    if (at != body.len) return .{ .status = .syntax };
    const v = std.fmt.parseFloat(f64, s) catch return .{ .status = .syntax };
    return if (std.math.isInf(v)) .{ .status = .range } else .{ .status = .ok, .value = v };
}

fn digitsAt(s: []const u8, at: *usize) ?usize {
    const start = at.*;
    while (at.* < s.len) : (at.* += 1) {
        if (std.ascii.isDigit(s[at.*])) continue;
        if (s[at.*] != '_') break;
        if (at.* == start or at.* + 1 >= s.len or !std.ascii.isDigit(s[at.* + 1])) return null;
    }
    return at.* - start;
}

/// Equal within 1 ULP (starlarktest's floateq).
pub fn near(x: f64, y: f64) bool {
    if (x == y) return true;
    if (std.math.isNan(x) or std.math.isNan(y)) return std.math.isNan(x) and std.math.isNan(y);
    const a: u64 = @bitCast(x);
    const b: u64 = @bitCast(y);
    return a == b +% 1 or b == a +% 1;
}
