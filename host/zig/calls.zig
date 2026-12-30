//! The calls that the program made to other servers, kept beside its journal
//! (FILE.calls), so that one that was cut off when the server ended isn't
//! lost without a word: the next start tells the program that it failed
//! (EXTENSIONS.md, "gRPC"). As host/serve/calls.go, with the same file:
//!
//!     {"release": ID}                       first: whose the calls are
//!     {"call": NAME, "id": .., "value": ..}  one that is made
//!     {"known": KEY, "at": N}               one that is over, or was there at the start
//!     {"done": KEY, "at": N}                one whose reply came: the journal's line that
//!                                           ends at.. begins at N - 1 (no N: there is none)
const std = @import("std");
const files = @import("files.zig");
const c = std.c;

const Allocator = std.mem.Allocator;
const Value = std.json.Value;
const gpa = std.heap.c_allocator;

pub const Made = struct {
    name: []const u8,
    id: Value,
    value: Value,

    /// What tells it from the others: its id in the program, or, if it has none, its value.
    pub fn key(m: Made, a: Allocator) ![]const u8 {
        var out: std.Io.Writer.Allocating = .init(a);
        const w = &out.writer;
        written(a, w, m) catch return error.OutOfMemory;
        return out.written();
    }

    fn written(a: Allocator, w: *std.Io.Writer, m: Made) !void {
        try w.writeByte('[');
        try json(a, w, .{ .string = m.name });
        try w.writeByte(',');
        try json(a, w, m.id);
        if (m.id == .null) {
            try w.writeByte(',');
            try json(a, w, m.value);
        }
        try w.writeByte(']');
    }
};

// As Go writes JSON, which has the same keys: an object's names in their order, and <, > and & escaped.
fn json(a: Allocator, w: *std.Io.Writer, v: Value) !void {
    switch (v) {
        .null => try w.writeAll("null"),
        .bool => |b| try w.writeAll(if (b) "true" else "false"),
        .number_string => |n| try w.writeAll(n),
        .integer => |n| try w.print("{d}", .{n}),
        .float => |n| try w.print("{d}", .{n}),
        .string => |s| {
            try w.writeByte('"');
            var i: usize = 0;
            while (i < s.len) : (i += 1) switch (s[i]) {
                '"', '\\' => |b| try w.print("\\{c}", .{b}),
                '\n' => try w.writeAll("\\n"),
                '\r' => try w.writeAll("\\r"),
                '\t' => try w.writeAll("\\t"),
                8 => try w.writeAll("\\b"),
                12 => try w.writeAll("\\f"),
                0...7, 11, 14...31, '<', '>', '&' => |b| try w.print("\\u{x:0>4}", .{b}),
                0xe2 => if (std.mem.startsWith(u8, s[i..], "\u{2028}") or std.mem.startsWith(u8, s[i..], "\u{2029}")) {
                    try w.print("\\u202{x}", .{s[i + 2] - 0xa0});
                    i += 2;
                } else try w.writeByte(s[i]),
                else => |b| try w.writeByte(b),
            };
            try w.writeByte('"');
        },
        .array => |l| {
            try w.writeByte('[');
            for (l.items, 0..) |x, i| {
                if (i > 0) try w.writeByte(',');
                try json(a, w, x);
            }
            try w.writeByte(']');
        },
        .object => |o| {
            const names = try a.dupe([]const u8, o.keys());
            std.mem.sort([]const u8, names, {}, struct {
                fn less(_: void, x: []const u8, y: []const u8) bool {
                    return std.mem.lessThan(u8, x, y);
                }
            }.less);
            try w.writeByte('{');
            for (names, 0..) |n, i| {
                if (i > 0) try w.writeByte(',');
                try json(a, w, .{ .string = n });
                try w.writeByte(':');
                try json(a, w, o.get(n).?);
            }
            try w.writeByte('}');
        },
    }
}

pub const CallLog = struct {
    path: []const u8,
    journal: []const u8,
    fd: c.fd_t = -1,
    arena: std.heap.ArenaAllocator = .init(gpa), // for all of these
    release: []const u8 = "", // of the calls in the file
    known: std.StringHashMapUnmanaged(i64) = .empty, // every call made, by key; and where its reply is ("at"), or 0
    open: std.StringArrayHashMapUnmanaged(Made) = .empty, // those that had no reply, in order

    /// Reads the calls recorded for the journal, before the program starts
    /// (which may write to the journal). error.Failed: why.
    pub fn read(journal: []const u8, why: *[]const u8) !CallLog {
        var x = CallLog{ .path = try std.fmt.allocPrint(gpa, "{s}.calls", .{journal}), .journal = try gpa.dupe(u8, journal) };
        const a = x.arena.allocator();
        const data = files.read(a, x.path) catch |e| return if (e == error.FileNotFound) x else e;
        const size = try lines(journal);
        var from: usize = 0;
        var n: usize = 1;
        while (std.mem.indexOfScalarPos(u8, data, from, '\n')) |to| : (n += 1) { // (one that is cut short is none)
            const line = data[from..to];
            from = to + 1;
            const r = std.json.parseFromSliceLeaky(Value, a, line, .{ .parse_numbers = false }) catch Value.null;
            if (r != .object) {
                why.* = try std.fmt.allocPrint(gpa, "{s}:{d}: not a record of calls", .{ x.path, n });
                return error.Failed;
            }
            const o = r.object;
            const at = if (o.get("at")) |v| (if (v == .number_string) std.fmt.parseInt(i64, v.number_string, 10) catch 0 else 0) else 0;
            // (if a reply isn't in the journal, it was in one that a rollback put aside)
            const there = if (at > 0 and at <= size) at else 0;
            if (o.get("call")) |name| {
                try x.opened(.{ .name = if (name == .string) name.string else "", .id = o.get("id") orelse .null, .value = o.get("value") orelse .null });
            } else if (o.get("known")) |k| {
                try x.known.put(a, k.string, there);
            } else if (o.get("done")) |k| {
                if (there > 0) try x.known.put(a, k.string, there);
                // (only the last can have been cut off before its reply was
                // journaled: they are written one at a time)
                const last = std.mem.indexOfScalarPos(u8, data, from, '\n') == null;
                if (!last or at != size + 1) _ = x.open.orderedRemove(k.string);
            } else if (o.get("release")) |v| x.release = if (v == .string) v.string else "";
        }
        return x;
    }

    fn opened(x: *CallLog, m: Made) !void {
        const k = try m.key(x.arena.allocator());
        if (!x.known.contains(k)) try x.known.put(x.arena.allocator(), k, 0);
        try x.open.put(x.arena.allocator(), k, m);
    }

    /// Writes the file anew, once the program runs: members are its calls
    /// now. One that the same release made, and that was never recorded, was cut
    /// off before it was sent. (Another release may have made it from old
    /// events: it is none.) Returns the calls that were cut off.
    pub fn begin(x: *CallLog, a: Allocator, members: []const Made) ![]const Made {
        const own = x.arena.allocator();
        const release = try releaseNow(own, x.journal);
        const same = release.len > 0 and std.mem.eql(u8, release, x.release);
        x.release = release;
        var now: std.StringHashMapUnmanaged(void) = .empty;
        for (members) |m| {
            const k = try m.key(own);
            try now.put(a, k, {});
            if (x.known.contains(k)) continue;
            if (same) try x.open.put(own, k, .{ .name = try own.dupe(u8, m.name), .id = try copied(own, m.id), .value = try copied(own, m.value) });
            try x.known.put(own, k, 0);
        }
        var out: std.Io.Writer.Allocating = .init(a);
        const w = &out.writer;
        try w.writeAll("{\"release\":");
        try json(a, w, .{ .string = release });
        try w.writeAll("}\n");
        const cut = try a.dupe(Made, x.open.values());
        for (cut) |m| try record(a, w, m);
        var gone: std.ArrayList([]const u8) = .empty;
        var it = x.known.iterator();
        while (it.next()) |e| {
            const k = e.key_ptr.*;
            if (x.open.contains(k)) continue;
            // (the program may have forgotten it)
            if (now.contains(k)) try keyed(a, w, "known", k, e.value_ptr.*) else try gone.append(a, k);
        }
        for (gone.items) |k| _ = x.known.remove(k);
        if (!files.replace(a, x.path, out.written())) return error.InputOutput;
        if (x.fd >= 0) _ = c.close(x.fd);
        x.fd = c.open(try a.dupeSentinel(u8, x.path, 0), .{ .ACCMODE = .WRONLY, .APPEND = true, .CLOEXEC = true });
        if (x.fd < 0) return error.InputOutput;
        return cut;
    }

    fn copied(a: Allocator, v: Value) !Value {
        var out: std.Io.Writer.Allocating = .init(a);
        json(a, &out.writer, v) catch return error.OutOfMemory;
        return std.json.parseFromSliceLeaky(Value, a, out.written(), .{ .parse_numbers = false });
    }

    fn record(a: Allocator, w: *std.Io.Writer, m: Made) !void {
        try w.writeAll("{\"call\":");
        try json(a, w, .{ .string = m.name });
        for ([_][]const u8{ "id", "value" }, [_]Value{ m.id, m.value }) |n, v| if (v != .null) {
            try w.print(",\"{s}\":", .{n});
            try json(a, w, v);
        };
        try w.writeAll("}\n");
    }

    fn keyed(a: Allocator, w: *std.Io.Writer, name: []const u8, key: []const u8, at: i64) !void {
        try w.print("{{\"{s}\":", .{name});
        try json(a, w, .{ .string = key });
        if (at != 0) try w.print(",\"at\":{d}", .{at});
        try w.writeAll("}\n");
    }

    /// Notes a call that is about to be made. It isn't synced to the
    /// disk: a call that isn't recorded, though the program has it, was cut off
    /// all the same.
    pub fn called(x: *CallLog, a: Allocator, m: Made) void {
        x.noteCall(a, m) catch |e| complain(e);
    }

    fn noteCall(x: *CallLog, a: Allocator, m: Made) !void {
        // (its key is kept for as long as the server runs; what it says, until it is over)
        const own = x.arena.allocator();
        const k = try own.dupe(u8, try m.key(a));
        if (!x.known.contains(k)) try x.known.put(own, k, 0);
        try x.open.put(own, k, m);
        var out: std.Io.Writer.Allocating = .init(a);
        try record(a, &out.writer, m);
        try x.write(out.written());
    }

    /// Notes that the call with that key was replied to, or failed. told:
    /// the program is given that, the journal's next line.
    pub fn over(x: *CallLog, a: Allocator, key: []const u8, told: bool) void {
        x.noteOver(a, key, told) catch |e| complain(e);
    }

    fn noteOver(x: *CallLog, a: Allocator, key: []const u8, told: bool) !void {
        const at = if (told) try lines(x.journal) + 1 else 0;
        _ = x.open.orderedRemove(key);
        if (x.known.getPtr(key)) |p| p.* = at else try x.known.put(x.arena.allocator(), try x.arena.allocator().dupe(u8, key), at);
        var out: std.Io.Writer.Allocating = .init(a);
        try keyed(a, &out.writer, "done", key, at);
        try x.write(out.written());
        if (x.fd >= 0 and c.fdatasync(x.fd) != 0) return error.InputOutput;
    }

    fn write(x: *CallLog, data: []const u8) !void {
        if (x.fd < 0) return; // (the program isn't running yet: begin writes it)
        if (c.write(x.fd, data.ptr, data.len) != data.len) return error.InputOutput;
    }

    fn complain(e: anyerror) void {
        std.debug.print("raisin: calls: {s}\n", .{files.why(e)});
    }
};

// The length of the journal's whole lines (0 if there is none).
fn lines(journal: []const u8) !i64 {
    const file = std.Io.Dir.cwd().openFile(files.io, journal, .{}) catch |e| return if (e == error.FileNotFound) 0 else e;
    defer file.close(files.io);
    var end = (try file.stat(files.io)).size;
    var buf: [1 << 14]u8 = undefined;
    while (end > 0) {
        const n = @min(end, buf.len);
        const got = try file.readPositionalAll(files.io, buf[0..n], end - n);
        if (std.mem.lastIndexOfScalar(u8, buf[0..got], '\n')) |k| return @intCast(end - n + k + 1);
        end -= n;
    }
    return 0;
}

// The id of the journal's current release (journal/recording.ray), or "".
pub fn releaseNow(a: Allocator, journal: []const u8) ![]const u8 {
    const n = std.mem.trim(u8, files.read(a, try std.fmt.allocPrint(a, "{s}.releases/current", .{journal})) catch return "", " \n");
    const data = files.read(a, try std.fmt.allocPrint(a, "{s}.releases/{s}/release.json", .{ journal, n })) catch return "";
    const x = std.json.parseFromSliceLeaky(struct { id: []const u8 = "" }, a, data, .{ .ignore_unknown_fields = true }) catch return "";
    return if (x.id.len > 0) std.fmt.allocPrint(a, "{s} {s}", .{ n, x.id }) else "";
}
