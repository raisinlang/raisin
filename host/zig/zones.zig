//! Time zones (the time module's time_query import; lib/time.ray), as Go's
//! time.LoadLocation reads them: files of the system's time zone database.
const std = @import("std");
const files = @import("files.zig");

const DIRS = [_][]const u8{ "/usr/share/zoneinfo/", "/usr/share/lib/zoneinfo/", "/usr/lib/locale/TZ/", "/etc/zoneinfo/" };

const Zone = struct { name: []const u8, offset: i64, dst: bool = false };
const Change = struct { when: i64, zone: usize };
const File = struct { changes: []Change, zones: []Zone, rest: []const u8 };

const gpa = std.heap.c_allocator;
var known: std.StringHashMapUnmanaged(?*File) = .empty;
var lock: std.atomic.Mutex = .unlocked; // (several threads have programs)

/// The answer to a question of lib/time.ray's (_time_host), in out, or null:
///   "now"                 "<seconds> <nanoseconds>" since 1970-01-01 UTC
///   "zone <name> <sec>"   "<offset> <abbreviation>" of the zone at that
///                         instant; null if there is no such zone
///   "names <name> <sec>"  "<abbreviation>:<offset> ..." of the zone's zones
pub fn answer(out: []u8, q: []const u8) ?[]const u8 {
    var w: std.Io.Writer = .fixed(out);
    if (std.mem.eql(u8, q, "now")) {
        const t = files.now();
        w.print("{d} {d}", .{ @divFloor(t, 1_000_000_000), @mod(t, 1_000_000_000) }) catch return null;
        return w.buffered();
    }
    const first = std.mem.indexOfScalar(u8, q, ' ') orelse return null;
    const last = std.mem.lastIndexOfScalar(u8, q, ' ').?;
    if (last <= first) return null;
    const sec = std.fmt.parseInt(i64, q[last + 1 ..], 10) catch return null;
    const file = load(q[first + 1 .. last]) orelse return null;
    if (std.mem.eql(u8, q[0..first], "names")) {
        for (file.zones, 0..) |z, i| w.print("{s}{s}:{d}", .{ if (i > 0) " " else "", z.name, z.offset }) catch return null;
    } else {
        const z = lookup(file, sec);
        w.print("{d} {s}", .{ z.offset, z.name }) catch return null;
    }
    return w.buffered();
}

fn load(name: []const u8) ?*File {
    while (!lock.tryLock()) std.atomic.spinLoopHint();
    defer lock.unlock();
    if (known.get(name)) |z| return z;
    const z = find(name) catch null;
    known.put(gpa, gpa.dupe(u8, name) catch return z, z) catch {};
    return z;
}

fn find(name: []const u8) !?*File {
    if (std.mem.eql(u8, name, "Local")) {
        // as Go: $TZ names it ("": UTC); unset, /etc/localtime
        const tz = files.env("TZ") orelse return read("/etc/localtime") orelse try utc();
        const n = if (std.mem.startsWith(u8, tz, ":")) tz[1..] else tz;
        if (n.len == 0) return try utc();
        if (n[0] == '/') return read(n) orelse try utc();
        return try find(n) orelse try utc();
    }
    if (files.env("ZONEINFO")) |dir| {
        if (read(try std.mem.concat(gpa, u8, &.{ dir, if (std.mem.endsWith(u8, dir, "/")) "" else "/", name }))) |z| return z;
    }
    for (DIRS) |dir| if (read(try std.mem.concat(gpa, u8, &.{ dir, name }))) |z| return z;
    return if (std.mem.eql(u8, name, "UTC")) try utc() else null;
}

fn utc() !*File {
    const f = try gpa.create(File);
    const zones = try gpa.alloc(Zone, 1);
    zones[0] = .{ .name = "UTC", .offset = 0 };
    f.* = .{ .changes = &.{}, .zones = zones, .rest = "" };
    return f;
}

fn read(path: []const u8) ?*File {
    const bytes = files.read(gpa, path) catch return null;
    return parse(bytes) catch null;
}

// A TZif file (RFC 8536).
fn parse(b: []const u8) !?*File {
    if (b.len < 44 or !std.mem.eql(u8, b[0..4], "TZif")) return null;
    const counts = struct {
        fn at(x: []const u8, from: usize) [6]usize {
            var n: [6]usize = undefined;
            for (&n, 0..) |*v, i| v.* = std.mem.readInt(u32, x[from + 20 + 4 * i ..][0..4], .big);
            return n;
        }
    }.at;
    var at: usize = 0;
    var n = counts(b, 0); // ut, std, leap, time, type, char
    const wide = b[4] >= '2';
    if (wide) { // version 2+: skip the 32-bit data; the same again with 64-bit times
        at = 44 + n[3] * 5 + n[4] * 6 + n[5] + n[2] * 8 + n[1] + n[0];
        n = counts(b, at);
    }
    at += 44;
    const size: usize = if (wide) 8 else 4;
    const changes = try gpa.alloc(Change, n[3]);
    for (changes, 0..) |*c, i| {
        const p = b[at + i * size ..];
        c.* = .{
            .when = if (wide) std.mem.readInt(i64, p[0..8], .big) else std.mem.readInt(i32, p[0..4], .big),
            .zone = b[at + n[3] * size + i],
        };
    }
    at += n[3] * (size + 1);
    const chars = b[at + n[4] * 6 ..][0..n[5]];
    const zones = try gpa.alloc(Zone, n[4]);
    for (zones, 0..) |*z, i| {
        const p = b[at + i * 6 ..];
        z.* = .{
            .name = std.mem.sliceTo(chars[p[5]..], 0),
            .offset = std.mem.readInt(i32, p[0..4], .big),
            .dst = p[4] != 0,
        };
    }
    at += n[4] * 6 + n[5] + n[2] * (size + 4) + n[1] + n[0];
    var rest: []const u8 = "";
    if (wide and at < b.len and b[at] == '\n') rest = std.mem.sliceTo(b[at + 1 ..], '\n');
    if (zones.len == 0) return null;
    const f = try gpa.create(File);
    f.* = .{ .changes = changes, .zones = zones, .rest = rest };
    return f;
}

// Go's Location.lookup.
fn lookup(f: *const File, sec: i64) Zone {
    const tx = f.changes;
    if (tx.len == 0 or sec < tx[0].when) return f.zones[firstZone(f)];
    var lo: usize = 0;
    var hi = tx.len;
    while (hi - lo > 1) {
        const mid = lo + (hi - lo) / 2;
        if (sec < tx[mid].when) hi = mid else lo = mid;
    }
    if (lo == tx.len - 1 and f.rest.len > 0) {
        if (posix(f.rest, sec)) |z| return z;
    }
    return f.zones[tx[lo].zone];
}

fn firstZone(f: *const File) usize {
    const used = for (f.changes) |c| {
        if (c.zone == 0) break true;
    } else false;
    if (!used) return 0;
    if (f.changes.len > 0 and f.zones[f.changes[0].zone].dst) {
        var i = f.changes[0].zone;
        while (i > 0) {
            i -= 1;
            if (!f.zones[i].dst) return i;
        }
    }
    for (f.zones, 0..) |z, i| if (!z.dst) return i;
    return 0;
}

const Rule = struct { kind: enum { julian, day, month }, day: i64, week: i64 = 0, mon: i64 = 0, time: i64 = 2 * 3600 };

const Spec = struct {
    s: []const u8,
    at: usize = 0,

    fn done(p: *const Spec) bool {
        return p.at >= p.s.len;
    }
    fn eat(p: *Spec, c: u8) bool {
        if (p.done() or p.s[p.at] != c) return false;
        p.at += 1;
        return true;
    }
    fn number(p: *Spec) ?i64 {
        const start = p.at;
        while (!p.done() and std.ascii.isDigit(p.s[p.at])) p.at += 1;
        return std.fmt.parseInt(i64, p.s[start..p.at], 10) catch null;
    }
    fn name(p: *Spec) ?[]const u8 {
        const start = p.at;
        if (p.eat('<')) {
            const end = std.mem.indexOfScalarPos(u8, p.s, p.at, '>') orelse return null;
            p.at = end + 1;
            return p.s[start + 1 .. end];
        }
        while (!p.done() and std.mem.indexOfScalar(u8, "0123456789,+-", p.s[p.at]) == null) p.at += 1;
        return if (p.at - start < 3) null else p.s[start..p.at];
    }
    fn offset(p: *Spec) ?i64 {
        const negative = p.eat('-');
        if (!negative) _ = p.eat('+');
        const hours = p.number() orelse return null;
        var min: i64 = 0;
        var sec: i64 = 0;
        if (p.eat(':')) min = p.number() orelse return null;
        if (p.eat(':')) sec = p.number() orelse return null;
        if (hours > 24 * 7 or min > 59 or sec > 59) return null;
        const v = hours * 3600 + min * 60 + sec;
        return if (negative) -v else v;
    }
    fn rule(p: *Spec) ?Rule {
        var r: Rule = undefined;
        if (p.eat('J')) {
            r = .{ .kind = .julian, .day = p.number() orelse return null };
        } else if (p.eat('M')) {
            const mon = p.number() orelse return null;
            if (!p.eat('.')) return null;
            const week = p.number() orelse return null;
            if (!p.eat('.')) return null;
            r = .{ .kind = .month, .mon = mon, .week = week, .day = p.number() orelse return null };
        } else r = .{ .kind = .day, .day = p.number() orelse return null };
        if (p.eat('/')) r.time = p.offset() orelse return null;
        return r;
    }
};

// The zone a POSIX TZ string (a TZif file's footer) gives at sec, as Go's
// tzset, or null if the string isn't understood.
fn posix(s: []const u8, sec: i64) ?Zone {
    var p = Spec{ .s = s };
    var a = Zone{ .name = p.name() orelse return null, .offset = -(p.offset() orelse return null) };
    if (p.done() or p.s[p.at] == ',') return a;
    var b = Zone{ .name = p.name() orelse return null, .offset = a.offset + 3600 };
    if (!p.done() and p.s[p.at] != ',') b.offset = -(p.offset() orelse return null);
    if (p.done()) p = .{ .s = ",M3.2.0,M11.1.0" }; // the default rules (tzcode)
    if (!p.eat(',') and !p.eat(';')) return null;
    const from = p.rule() orelse return null;
    if (!p.eat(',')) return null;
    const to = p.rule() orelse return null;
    if (!p.done()) return null;
    const days = @divFloor(sec, 86400);
    const year = yearOf(days);
    const ysec = sec - daysBefore(year) * 86400;
    var start = inYear(from, a.offset, year);
    var end = inYear(to, b.offset, year);
    if (end < start) { // the southern hemisphere: summer time spans the new year
        std.mem.swap(i64, &start, &end);
        std.mem.swap(Zone, &a, &b);
    }
    return if (ysec < start or ysec >= end) a else b;
}

fn isLeap(y: i64) bool {
    return @mod(y, 4) == 0 and (@mod(y, 100) != 0 or @mod(y, 400) == 0);
}

// Days from 1970-01-01 to a year's first.
fn daysBefore(year: i64) i64 {
    const y = year - 1;
    return y * 365 + @divFloor(y, 4) - @divFloor(y, 100) + @divFloor(y, 400) - 719162;
}

fn yearOf(days: i64) i64 {
    var y = 1970 + @divFloor(days, 365);
    while (daysBefore(y) > days) y -= 1;
    while (daysBefore(y + 1) <= days) y += 1;
    return y;
}

const MONTHS = [_]i64{ 0, 31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334, 365 };

fn inYear(r: Rule, offset: i64, year: i64) i64 {
    var d: i64 = r.day;
    if (r.kind == .julian) {
        d = r.day - 1 + @as(i64, if (isLeap(year) and r.day >= 60) 1 else 0);
    } else if (r.kind == .month) {
        const m: usize = @intCast(std.math.clamp(r.mon, 1, 12));
        const leap: i64 = if (isLeap(year)) 1 else 0;
        const first = MONTHS[m - 1] + (if (m > 2) leap else 0);
        const weekday = @mod(daysBefore(year) + first + 4, 7); // (1970-01-01 was a Thursday)
        d = r.day - weekday;
        if (d < 0) d += 7;
        const in = MONTHS[m] - MONTHS[m - 1] + (if (m == 2) leap else 0);
        var i: i64 = 1;
        while (i < r.week and d + 7 < in) : (i += 1) d += 7;
        d += first;
    }
    return d * 86400 + r.time - offset;
}
