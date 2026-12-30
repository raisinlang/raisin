//! What a copy of a server knows of what the copies agree on, on disk (design/clusters.md):
//! the entries of their log, and whom it voted for, in one file. The file only grows, by
//! lines, and begins anew now and then without the entries that the journal has long had:
//!
//!   base N TERM AT MEMBERS   (the first line) entries up to N are in the journal, whose first AT bytes they are
//!   vote TERM NAME           the latest term, and who has this copy's vote in it (or nobody)
//!   KIND N TERM TEXT         an entry (Entry.Kind)
//!   cut N                    what was after entry N isn't there any more
//!
//! Before each is a checksum: when the machine goes down, what wasn't synced may be there in
//! part. Nobody was told of that, so the file ends before it.
//!
//! One thread changes it (copies.zig's); others read entries under its mutex.
const std = @import("std");
const files = @import("files.zig");
const c = std.c;

const Allocator = std.mem.Allocator;
const gpa = std.heap.c_allocator;

pub const Entry = struct {
    pub const Kind = enum(u8) {
        line = 'l', // the journal's next line
        nothing = 'n', // a leader's first
        members = 'm', // who the copies are, from here on
        sent = 's', // what was sent to other systems before the next line
        over = 'o', // a call to another system that is over
        check = 'k', // what the leader's state comes to
        adopt = 'a', // from here on the journal is another (cluster.zig's adopt)
    };
    term: u64,
    kind: Kind,
    text: []const u8,
};

pub const Base = struct { n: u64 = 0, term: u64 = 0, at: u64 = 0, members: []const u8 = "{}" };

pub const Log = struct {
    path: []const u8,
    fd: c.fd_t = -1,
    base: Base = .{},
    entries: std.ArrayList(Entry) = .empty, // from base.n + 1 on
    term: u64 = 0,
    vote: []const u8 = "",
    size: u64 = 0,
    out: std.ArrayList(u8) = .empty, // not written yet
    lost: bool = false, // was there something after what could be read?

    /// null: there is none. What it returns stays where it is.
    pub fn open(path: []const u8) !?*Log {
        const text = files.read(gpa, path) catch |e| return if (e == error.FileNotFound) null else e;
        defer gpa.free(text);
        const l = try gpa.create(Log);
        l.* = .{ .path = try gpa.dupe(u8, path) };
        var at: usize = 0;
        while (std.mem.indexOfScalarPos(u8, text, at, '\n')) |end| {
            if (!try l.take(text[at..end], at == 0)) break;
            at = end + 1;
        }
        if (at == 0) return error.InvalidLog;
        l.lost = at < text.len;
        l.size = at;
        try l.openEnd();
        if (l.lost) {
            if (c.ftruncate(l.fd, @intCast(at)) != 0) return error.InputOutput;
            try l.sync();
        }
        return l;
    }

    /// A new one, in place of any that is there.
    pub fn create(path: []const u8, base: Base) !*Log {
        const l = try gpa.create(Log);
        l.* = .{ .path = try gpa.dupe(u8, path) };
        l.base = .{ .n = base.n, .term = base.term, .at = base.at, .members = try gpa.dupe(u8, base.members) };
        l.term = base.term;
        try l.anew();
        return l;
    }

    pub fn close(l: *Log) void {
        if (l.fd >= 0) _ = c.close(l.fd);
        l.fd = -1;
    }

    fn openEnd(l: *Log) !void {
        l.fd = c.open(&try std.posix.toPosixPath(l.path), .{ .ACCMODE = .WRONLY, .APPEND = true, .CLOEXEC = true }, @as(c.mode_t, 0));
        if (l.fd < 0) return error.InputOutput;
    }

    // Is that line whole? Then it counts.
    fn take(l: *Log, text: []const u8, first: bool) !bool {
        if (text.len < 9 or text[8] != ' ') return false;
        const sum = std.fmt.parseInt(u32, text[0..8], 16) catch return false;
        const body = text[9..];
        if (std.hash.Crc32.hash(body) != sum) return false;
        var words = std.mem.splitScalar(u8, body, ' ');
        const what = words.first();
        const n = std.fmt.parseInt(u64, words.next() orelse return false, 10) catch return false;
        if (first != std.mem.eql(u8, what, "base")) return false;
        if (first) {
            const term = std.fmt.parseInt(u64, words.next() orelse return false, 10) catch return false;
            const at = std.fmt.parseInt(u64, words.next() orelse return false, 10) catch return false;
            l.base = .{ .n = n, .term = term, .at = at, .members = try gpa.dupe(u8, words.rest()) };
            l.term = term;
        } else if (std.mem.eql(u8, what, "vote")) {
            l.term = n;
            l.vote = try gpa.dupe(u8, words.rest());
        } else if (std.mem.eql(u8, what, "cut")) {
            if (n < l.base.n or n > l.last()) return false;
            l.shorten(n);
        } else {
            const term = std.fmt.parseInt(u64, words.next() orelse return false, 10) catch return false;
            if (what.len != 1 or n != l.last() + 1) return false;
            const kind = std.enums.fromInt(Entry.Kind, what[0]) orelse return false;
            try l.entries.append(gpa, .{ .term = term, .kind = kind, .text = try gpa.dupe(u8, words.rest()) });
        }
        return true;
    }

    pub fn last(l: *const Log) u64 {
        return l.base.n + l.entries.items.len;
    }

    /// Entry n, which is after the base.
    pub fn get(l: *const Log, n: u64) Entry {
        return l.entries.items[@intCast(n - l.base.n - 1)];
    }

    fn line(l: *Log, comptime f: []const u8, args: anytype) !void {
        const from = l.out.items.len;
        try l.out.print(gpa, "00000000 " ++ f, args);
        var sum: [8]u8 = undefined;
        _ = std.fmt.bufPrint(&sum, "{x:0>8}", .{std.hash.Crc32.hash(l.out.items[from + 9 ..])}) catch unreachable;
        @memcpy(l.out.items[from..][0..8], &sum);
        try l.out.append(gpa, '\n');
    }

    fn entryLine(l: *Log, n: u64, e: Entry) !void {
        try l.line("{c} {d} {d} {s}", .{ @backingInt(e.kind), n, e.term, e.text });
    }

    /// The next entry, whose text has no newline; it stays the caller's.
    pub fn add(l: *Log, e: Entry) !void {
        try l.entries.append(gpa, .{ .term = e.term, .kind = e.kind, .text = try gpa.dupe(u8, e.text) });
        try l.entryLine(l.last(), e);
    }

    pub fn cut(l: *Log, n: u64) !void {
        l.shorten(n);
        try l.line("cut {d}", .{n});
    }

    fn shorten(l: *Log, n: u64) void {
        const keep: usize = @intCast(n - l.base.n);
        for (l.entries.items[keep..]) |e| gpa.free(e.text);
        l.entries.shrinkRetainingCapacity(keep);
    }

    pub fn votes(l: *Log, term: u64, who: []const u8) !void {
        l.term = term;
        l.vote = try gpa.dupe(u8, who);
        try l.line("vote {d} {s}", .{ term, who });
    }

    /// Returns once all that was added is on disk.
    pub fn sync(l: *Log) !void {
        try l.write();
        if (c.fdatasync(l.fd) != 0) return error.InputOutput;
    }

    fn write(l: *Log) !void {
        var rest: []const u8 = l.out.items;
        while (rest.len > 0) {
            const n = c.write(l.fd, rest.ptr, rest.len);
            if (n < 0) {
                if (c.errno(n) == .INTR) continue;
                return if (c.errno(n) == .NOSPC) error.NoSpaceLeft else error.InputOutput;
            }
            rest = rest[@intCast(n)..];
        }
        l.size += l.out.items.len;
        l.out.clearRetainingCapacity();
    }

    /// Entries up to n are in the journal, on disk, whose first at bytes they are.
    pub fn drop(l: *Log, n: u64, at: u64, members: []const u8) !void {
        const k: usize = @intCast(n - l.base.n);
        const term = if (k == 0) l.base.term else l.get(n).term;
        for (l.entries.items[0..k]) |e| gpa.free(e.text);
        try l.entries.replaceRange(gpa, 0, k, &.{});
        l.base = .{ .n = n, .term = term, .at = at, .members = try gpa.dupe(u8, members) };
        try l.anew();
    }

    // The file, written again: whole, or (after a crash) as it was.
    fn anew(l: *Log) !void {
        l.out.clearRetainingCapacity();
        try l.line("base {d} {d} {d} {s}", .{ l.base.n, l.base.term, l.base.at, l.base.members });
        try l.line("vote {d} {s}", .{ l.term, l.vote });
        for (l.entries.items, l.base.n + 1..) |e, n| try l.entryLine(n, e);
        const new = try std.mem.concat(gpa, u8, &.{ l.path, ".new" });
        defer gpa.free(new);
        files.remove(new);
        const fd = c.open(&try std.posix.toPosixPath(new), .{ .ACCMODE = .WRONLY, .APPEND = true, .CREAT = true, .CLOEXEC = true }, @as(c.mode_t, 0o600));
        if (fd < 0) return error.InputOutput;
        l.close();
        l.fd = fd;
        l.size = 0;
        try l.sync();
        try files.rename(new, l.path);
        const dir = c.open(&try std.posix.toPosixPath(std.fs.path.dirname(l.path) orelse "."), .{ .CLOEXEC = true }, @as(c.mode_t, 0));
        if (dir >= 0) {
            _ = c.fsync(dir); // (not all file systems can)
            _ = c.close(dir);
        }
    }
};

const testing = std.testing;

fn expect(l: *const Log, base: u64, texts: []const []const u8, term: u64, vote: []const u8) !void {
    try testing.expectEqual(base, l.base.n);
    try testing.expectEqual(texts.len, l.entries.items.len);
    for (texts, l.entries.items) |x, e| try testing.expectEqualStrings(x, e.text);
    try testing.expectEqual(term, l.term);
    try testing.expectEqualStrings(vote, l.vote);
}

test "a log is there again" {
    files.io = testing.io;
    var dir = testing.tmpDir(.{});
    defer dir.cleanup();
    const path = try std.fmt.allocPrint(gpa, ".zig-cache/tmp/{s}/log", .{dir.sub_path});
    try testing.expectEqual(null, try Log.open(path));
    var l = try Log.create(path, .{ .n = 7, .term = 2, .at = 100, .members = "{\"a b\":1}" });
    try l.votes(3, "one of them");
    try l.add(.{ .term = 3, .kind = .nothing, .text = "" });
    try l.add(.{ .term = 3, .kind = .line, .text = "order : struct(name = \"a  b\")" });
    try l.add(.{ .term = 3, .kind = .line, .text = "wrong" });
    try l.cut(9);
    try l.add(.{ .term = 4, .kind = .line, .text = "right" });
    try l.votes(4, "");
    try l.sync();
    const all = [_][]const u8{ "", "order : struct(name = \"a  b\")", "right" };
    try expect(l, 7, &all, 4, "");
    l.close();
    l = (try Log.open(path)).?;
    try expect(l, 7, &all, 4, "");
    try testing.expectEqualStrings("{\"a b\":1}", l.base.members);
    try testing.expectEqual(4, l.get(10).term);
    try testing.expect(!l.lost);

    // begun anew
    try l.drop(9, 130, "{}");
    try expect(l, 9, &.{"right"}, 4, "");
    try l.add(.{ .term = 4, .kind = .line, .text = "more" });
    try l.sync();
    l.close();
    const whole = try files.read(gpa, path);

    // wherever the file ends, what was whole before that is there
    for (0..whole.len + 1) |n| {
        try files.write(path, whole[0..n]);
        const got = Log.open(path) catch |e| {
            try testing.expectEqual(error.InvalidLog, e);
            try testing.expect(std.mem.indexOfScalar(u8, whole[0..n], '\n') == null);
            continue;
        };
        const lines = std.mem.count(u8, whole[0..n], "\n");
        try testing.expectEqual(lines -| 2, got.?.entries.items.len);
        try got.?.add(.{ .term = 5, .kind = .line, .text = "after" });
        try got.?.sync();
        got.?.close();
        try testing.expectEqual(lines -| 2 + 1, (try Log.open(path)).?.entries.items.len);
    }
    // ... or has something else in it
    whole[whole.len - 3] ^= 1;
    try files.write(path, whole);
    l = (try Log.open(path)).?;
    try expect(l, 9, &.{"right"}, 4, "");
    try testing.expect(l.lost);
}
