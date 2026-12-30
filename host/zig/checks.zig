//! Whether the programs of a server's copies (cluster.zig) come to the same: each sums up
//! what its variables became, from one multiple of --backups_check lines of the journal to
//! the next, and the others compare that with the sum of the one that leads.
const std = @import("std");
const files = @import("files.zig");
const Allocator = std.mem.Allocator;
const eql = std.mem.eql;
const starts = std.mem.startsWith;
const Sha = std.crypto.hash.sha2.Sha256;

pub const Checks = struct {
    every: u64,
    of: [96]u8 = undefined, // which program they are of
    of_len: usize = 0,
    fed: u64 = 0, // lines that the program had
    new: bool = false, // is what it says now of a line that it was given?
    past: bool = false, // is that of both sides of a multiple?
    whole: bool = false, // is sum of all since the last multiple?
    sum: Sha = .init(.{}),
    last: ?struct { at: u64, sum: [32]u8 } = null,

    /// The program was started, from the journal.
    pub fn begin(x: *Checks, a: Allocator, journal: []const u8, release: []const u8) !void {
        const text = files.read(a, journal) catch |e| if (e == error.FileNotFound) "" else return e;
        x.* = .{ .every = x.every, .fed = std.mem.count(u8, text, "\n") };
        x.whole = x.fed % x.every == 0;
        x.of_len = @min(release.len, x.of.len);
        @memcpy(x.of[0..x.of_len], release[0..x.of_len]);
    }

    /// What it said for its next lines (serve/host.ray's tell): "N\nTEXT", or "N+\nTEXT" if that isn't all.
    /// Returns what the others are to be told, if this copy leads.
    pub fn told(x: *Checks, a: Allocator, said: []const u8) !?[]const u8 {
        const nl = std.mem.indexOfScalar(u8, said, '\n') orelse return error.InvalidArgument;
        const more = std.mem.endsWith(u8, said[0..nl], "+");
        const n = try std.fmt.parseInt(u64, said[0 .. nl - @intFromBool(more)], 10);
        for (0..n) |_| {
            x.past = x.past or x.new and x.fed % x.every == 0;
            x.fed += 1;
            x.new = true;
        }
        if (!x.new) return null; // (what it says as it starts: others may have started at another line)
        var lines = std.mem.splitScalar(u8, said[nl + 1 ..], '\n');
        while (lines.next()) |l| if (starts(u8, l, "%") and !starts(u8, l, "%%") and !starts(u8, l, "%serve ")) {
            x.sum.update(l);
            x.sum.update("\n");
        };
        if (more) return null;
        x.new = false;
        if (x.past) {
            x.past = false;
            x.whole = false;
            x.sum = .init(.{});
        }
        if (x.fed % x.every != 0) return null;
        x.last = null;
        if (x.whole) {
            x.last = .{ .at = x.fed, .sum = undefined };
            x.sum.final(&x.last.?.sum);
        }
        x.sum = .init(.{});
        x.whole = true;
        return if (x.last) |l| try std.fmt.allocPrint(a, "{d} {x} {s}", .{ l.at, &l.sum, x.of[0..x.of_len] }) else null;
    }

    /// false: this copy had the same lines as the one that leads, and came to something else.
    pub fn same(x: *const Checks, a: Allocator, theirs: []const u8) !bool {
        const l = x.last orelse return true;
        const own = try std.fmt.allocPrint(a, "{d} {x} {s}", .{ l.at, &l.sum, x.of[0..x.of_len] });
        if (eql(u8, own, theirs)) return true;
        var p = std.mem.splitScalar(u8, own, ' ');
        var q = std.mem.splitScalar(u8, theirs, ' ');
        if (!eql(u8, p.first(), q.first())) return true;
        _ = p.next();
        _ = q.next();
        return !eql(u8, p.rest(), q.rest()); // (of another release)
    }
};

test "sums of the same lines are the same" {
    var arena: std.heap.ArenaAllocator = .init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var x = Checks{ .every = 2, .whole = true };
    var y = x;
    try std.testing.expect(try x.told(a, "1\n%a 1") == null);
    try std.testing.expect(try y.told(a, "1+\n%a 1") == null);
    try std.testing.expect(try y.told(a, "0\nlog") == null);
    const s = (try x.told(a, "1\n%b 2")).?;
    _ = try y.told(a, "1\n%b 2");
    try std.testing.expect(try y.same(a, s));
    _ = try x.told(a, "2\n%c 2");
    try std.testing.expect(try x.same(a, s)); // (at another line)
    const t = (try y.told(a, "2\n%c 3")).?;
    try std.testing.expect(!try x.same(a, t));
}
