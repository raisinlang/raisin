//! Dividing a group of events in two while it takes some (raisin serve --divide=K; EXTENSIONS.md,
//! "Dividing a group"; design/balance.md).
//!
//! Group K's program has one group's rows, and one core's worth of events. To divide it, the copies of
//! another group begin as copies of K, on other servers or on the same ones: they hear of all that K's agree on, as any copy
//! does, and run the program, but have no vote, and take no requests (shadows: cluster/servers.ray).
//! Once they have all, K's copies agree on one more line of their journal, `\0divide {...}`. At that line K's
//! program drops the rows that go to the new group. A shadow gets the line as the other half's: its program
//! drops those that stay, and from there on it is a copy of the new group, with a log and a leader of its own
//! (cluster.zig's divided). As it is a line of the journal, every copy, and every replay, does the
//! same at the same event (compiler/ext/reactive.ray, "whose row it is", which has the rows of each).
//!
//! The servers' list (cluster/list.ray) says that the new group is there, and, once it leads, that the division is
//! done: from then on, a request's group is found by one more bit of its key (groups.zig's Layout). A server in front
//! that doesn't know that yet says so with each request (its epoch: the newest division of the group that it
//! knows), and the group doesn't take it: it is sent again once that server knows.
const std = @import("std");
const files = @import("files.zig");
const keys_ = @import("keys.zig");
const after = @import("plain.zig").after;

const Allocator = std.mem.Allocator;
const eql = std.mem.eql;

pub const LINE = "\x00divide ";
pub const OWNS = "\x00owns ";
/// Said to a server that doesn't know yet that the group was divided: nothing was done.
pub const STALE = "raisin: the group was divided";
/// What the server in front knows of the group's divisions, with a request, and (with a page's answer) that it is too little.
pub const EPOCH = "raisin-epoch";

/// How a group is divided: the text of the journal's line. The keys (an independent key's value; with several such keys, after
/// its field and "=") go to the new group, or stay, by a bit of their hash, but for those named.
pub const Split = struct {
    new: u32, // the new group's number
    goes: []const []const u8 = &.{},
    stays: []const []const u8 = &.{},
    only: []const u8 = "", // only what has this value of the related key goes (--spread), or ""
    named: u8 = 0, // 1: there are several independent keys
    mine: u8 = 0, // 1: the group whose journal has it is the new one

    /// Does an event go to the new group (compiler/ext/reactive.ray's _r_half says the same of a
    /// row)? v: its value of key i, which is field; r: that of the related key.
    pub fn half(s: *const Split, i: usize, field: []const u8, v: []const u8, r: []const u8) bool {
        if (s.only.len > 0 and (!eql(u8, r, s.only) or i != 0)) return false;
        for (s.goes) |k| if (s.is(k, field, v)) return true;
        for (s.stays) |k| if (s.is(k, field, v)) return false;
        return keys_.hashBit(v, s.new);
    }

    fn is(s: *const Split, key: []const u8, field: []const u8, v: []const u8) bool {
        if (s.named == 0) return eql(u8, key, v);
        const rest = after(key, field) orelse return false;
        return rest.len > 0 and rest[0] == '=' and eql(u8, rest[1..], v);
    }

    /// The journal's line, or what the program is asked before.
    pub fn text(s: Split, a: Allocator, before: []const u8, mine: u8) ![]const u8 {
        var x = s;
        x.mine = mine;
        return std.fmt.allocPrint(a, "{s}{f}", .{ before, std.json.fmt(x, .{ .emit_strings_as_arrays = false }) });
    }

    pub fn of(a: Allocator, line: []const u8) !?Split {
        const json = after(line, LINE) orelse return null;
        return try std.json.parseFromSliceLeaky(Split, a, json, .{ .ignore_unknown_fields = true, .allocate = .alloc_always });
    }
};

/// The line that tells the program by which keys the groups go (values["~owns[]"]).
pub fn owns(a: Allocator, k: *const keys_.Keys) ![]const u8 {
    const Other = struct {
        x: *const std.StringArrayHashMapUnmanaged([]const u8),
        pub fn jsonStringify(o: @This(), w: *std.json.Stringify) !void {
            try w.beginObject();
            for (o.x.keys(), o.x.values()) |n, v| {
                try w.objectField(n);
                try w.write(v);
            }
            try w.endObject();
        }
    };
    const all = try a.alloc(struct { []const u8, Other }, k.keys.len);
    for (all, k.keys) |*to, *x| to.* = .{ x.field, .{ .x = &x.other } };
    return std.fmt.allocPrint(a, "{s}{f}", .{ OWNS, std.json.fmt(.{ .keys = all, .related = k.related }, .{ .emit_strings_as_arrays = false }) });
}

/// What a journal says of that: the number of the last group that was made of its group, or that it was made as, and
/// the last line about its keys.
pub const Found = struct { epoch: u32 = 0, owned: []const u8 = "" };

pub fn scan(a: Allocator, journal: []const u8) !Found {
    var out = Found{};
    if (journal.len == 0) return out;
    const text = files.read(a, journal) catch |e| return if (e == error.FileNotFound) out else e;
    defer a.free(text);
    var at: usize = 0;
    while (at < text.len) {
        const end = std.mem.indexOfScalarPos(u8, text, at, '\n') orelse break;
        const line = text[at..end];
        at = end + 1;
        if (line.len == 0 or line[0] != 0) continue;
        if (try Split.of(a, line)) |s| out.epoch = s.new else if (std.mem.startsWith(u8, line, OWNS)) out.owned = try a.dupe(u8, line);
    }
    return out;
}

/// For tests/groups_divide.mjs, which kills a server at each point of a division: while the file that RAISIN_DIVIDE_AT names
/// says that point, whoever comes to it says so in FILE.now, and stays there.
pub fn at_(point: []const u8, who: []const u8) void {
    const path = files.env("RAISIN_DIVIDE_AT") orelse return;
    var arena: std.heap.ArenaAllocator = .init(std.heap.c_allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const said = files.read(a, path) catch return;
    if (!eql(u8, std.mem.trim(u8, said, " \n"), point)) return;
    files.rename(path, std.mem.concat(a, u8, &.{ path, ".was" }) catch return) catch return; // (another was first)
    @import("cluster.zig").writeSynced(a, std.mem.concat(a, u8, &.{ path, ".now" }) catch return, who) catch return;
    std.Io.sleep(files.io, .fromMilliseconds(20_000), .awake) catch {};
}

test "halves" {
    const s = Split{ .new = 3, .goes = &.{"A"}, .stays = &.{"B"} };
    try std.testing.expect(s.half(0, "id", "A", "") and !s.half(0, "id", "B", ""));
    var n: usize = 0;
    for (0..1000) |i| {
        var b: [8]u8 = undefined;
        n += @intFromBool(s.half(0, "id", std.fmt.bufPrint(&b, "K{d}", .{i}) catch unreachable, ""));
    }
    try std.testing.expect(n > 400 and n < 600);
    const t = Split{ .new = 3, .goes = &.{"id=A"}, .only = "X", .named = 1 };
    try std.testing.expect(t.half(0, "id", "A", "X") and !t.half(0, "id", "A", "Y") and !t.half(1, "id", "A", "X"));
    var arena: std.heap.ArenaAllocator = .init(std.testing.allocator);
    defer arena.deinit();
    const line = try s.text(arena.allocator(), LINE, 1);
    try std.testing.expectEqualStrings("\x00divide {\"new\":3,\"goes\":[\"A\"],\"stays\":[\"B\"],\"only\":\"\",\"named\":0,\"mine\":1}", line);
    try std.testing.expectEqual(1, (try Split.of(arena.allocator(), line)).?.mine);
}
