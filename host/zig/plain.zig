//! A program on its own, as the command line runs it, in V8 or as native code:
//! what the options do that say how it runs, and its standard input and output.
const std = @import("std");
const files = @import("files.zig");
const host = @import("host.zig");

const Allocator = std.mem.Allocator;
const starts = std.mem.startsWith;
const eql = std.mem.eql;

pub fn after(a: []const u8, prefix: []const u8) ?[]const u8 {
    return if (starts(u8, a, prefix) and a.len > prefix.len) a[prefix.len..] else null;
}

fn nameList(c: u8) bool {
    return std.ascii.isAlphanumeric(c) or c == '_' or c == ',' or c == '*';
}

/// Where a program's input is kept, and comes from first (journal.zig). An
/// error.Refused: why says why the program can't go on.
pub const Journal = struct {
    pub const VTable = struct {
        replaying: *const fn (*Journal) anyerror!bool,
        replay: *const fn (*Journal) anyerror!?[]const u8,
        due: *const fn (*Journal) anyerror!void,
        add: *const fn (*Journal, []const u8) anyerror!void,
        snapshot: *const fn (*Journal) anyerror!void,
        writes: *const fn (*Journal, []const files.Output, host.Client.Writer) anyerror!bool,
        sent: *const fn (*Journal, []const u8) anyerror!bool,
        read: *const fn (*Journal, Allocator, []const u8) anyerror![]u8,
        clock: *const fn (*Journal, []const u8) []const u8,
    };
    vtable: *const VTable,
    why: []const u8 = "",
};

pub const Options = struct {
    changes: bool = false, // print what each update changed
    live: bool = false, // ... but not those of the journal's replay
    changes_of: []const u8 = "",
    keys: ?[]const u8 = null, // K/N: it is to give only the keys K, K + N, K + 2N... to new members

    /// false: that isn't one of them.
    pub fn take(o: *Options, x: []const u8) bool {
        if (eql(u8, x, "--changes") or eql(u8, x, "--changes=live")) {
            o.changes = true;
            o.live = x.len > "--changes".len;
        } else if (after(x, "--changes_of=")) |v| {
            for (v) |c| if (!nameList(c)) return false;
            o.changes_of = v;
        } else if (after(x, "--keys=")) |v| {
            const slash = std.mem.indexOfScalar(u8, v, '/') orelse return false;
            _ = std.fmt.parseInt(u64, v[0..slash], 10) catch return false;
            if ((std.fmt.parseInt(u64, v[slash + 1 ..], 10) catch return false) == 0) return false;
            o.keys = v;
        } else return false;
        return true;
    }
};

/// A program on its own: its input is standard input, a line at a time.
pub const Plain = struct {
    client: host.Client = .{ .vtable = &.{ .write = write, .line = line, .save = save, .read = readFile, .clock = clock } },
    a: Allocator,
    options: Options,
    journal: ?*Journal = null,
    called: ?*Called = null, // in place of standard input and output
    asked: bool = false,
    names: enum { no, wanted, asked } = .no, // files that it takes the names of
    told: std.ArrayList([]u8) = .empty, // lines that its own updates gave it
    given: []u8 = "", // a line that was made here, until the next is asked for
    pending: std.ArrayList(u8) = .empty, // of what it tells its host: a line's beginning
    at_start: bool = true, // of a line of its output
    input: std.ArrayList(u8) = .empty,
    from: usize = 0, // where what isn't given yet begins in input
    end: bool = false, // of standard input

    /// Of a program that is called for the lines that it is given: a server's.
    pub const Called = struct {
        due: std.ArrayList([]const u8) = .empty, // lines that it hasn't been given
        next: usize = 0, // the first of them
        printed: std.ArrayList(u8) = .empty, // what it printed, errors too, in order
    };

    fn of(c: *host.Client) *Plain {
        return @fieldParentPtr("client", c);
    }

    fn put(p: *Plain, fd: std.posix.fd_t, b: []const u8) void {
        if (p.called) |c| c.printed.appendSlice(p.a, b) catch @panic("no memory") else files.put(fd, b);
    }

    fn write(c: *host.Client, to: host.Stream, b: []const u8) void {
        const p = of(c);
        switch (to) {
            .err => p.put(2, b),
            .out => if (p.options.changes) p.marked(b) else p.put(1, b),
            .feed => p.feed(b) catch @panic("no memory"),
        }
    }

    // The program's own lines that start with "%" get another "%" in front, so
    // that a reader can tell them from the changes.
    fn marked(p: *Plain, b: []const u8) void {
        var rest = b;
        while (rest.len > 0) {
            if (p.at_start and rest[0] == '%') p.put(1, "%");
            const n = if (std.mem.indexOfScalar(u8, rest, '\n')) |i| i + 1 else rest.len;
            p.put(1, rest[0..n]);
            p.at_start = rest[n - 1] == '\n';
            rest = rest[n..];
        }
    }

    fn feed(p: *Plain, b: []const u8) !void {
        var rest = b;
        while (std.mem.indexOfScalar(u8, rest, '\n')) |i| {
            try p.pending.appendSlice(p.a, rest[0 .. i + 1]);
            rest = rest[i + 1 ..];
            const l = p.pending.items;
            if (after(l, "write_failed ")) |x| {
                if (!p.replaying()) try p.told.append(p.a, try std.fmt.allocPrint(p.a, "write_failed : {s}", .{x[0 .. x.len - 1]}));
            } else if (eql(u8, l, "files\n")) {
                if (p.names == .no) p.names = .wanted;
            } else if (after(l, "give ")) |x| {
                if (!p.replaying()) try p.told.append(p.a, try p.a.dupe(u8, x[0 .. x.len - 1]));
            } else if (after(l, "answer ")) |x| {
                p.put(1, "%");
                p.put(1, x);
            } else if (p.options.changes and l[0] == '%') p.put(1, l);
            p.pending.clearRetainingCapacity();
        }
        try p.pending.appendSlice(p.a, rest);
    }

    fn give(p: *Plain, l: []u8) !void {
        p.a.free(p.given);
        p.given = l;
    }

    // Files that couldn't be written, and what files have, come as lines of
    // input, so the journal's replay has them already.
    fn replaying(p: *Plain) bool {
        const j = p.journal orelse return false;
        return j.vtable.replaying(j) catch false; // (it is told when it asks for a line)
    }

    fn save(c: *host.Client, a: Allocator, all: []const files.Output, by: host.Client.Writer) anyerror!?[]const u8 {
        if (of(c).journal) |j| if (!(j.vtable.writes(j, all, by) catch |e| return if (e == error.Refused) try a.dupe(u8, j.why) else e)) return null;
        return files.writeAll(a, all);
    }

    fn line(c: *host.Client, before: i32) anyerror!?[]const u8 {
        const p = of(c);
        return p.nextLine(before) catch |e| {
            if (p.journal) |j| c.why = j.why;
            return e;
        };
    }

    fn readFile(c: *host.Client, a: Allocator, path: []const u8) anyerror![]u8 {
        const j = of(c).journal orelse return files.read(a, path);
        return j.vtable.read(j, a, path);
    }

    fn clock(c: *host.Client, now: []const u8) []const u8 {
        const j = of(c).journal orelse return now;
        return j.vtable.clock(j, now);
    }

    // Input applies after the program's top level: none at sync points.
    fn nextLine(p: *Plain, before: i32) !?[]const u8 {
        if (p.options.keys) |k| {
            p.options.keys = null;
            const slash = std.mem.indexOfScalar(u8, k, '/').?;
            try p.give(try std.fmt.allocPrint(p.a, "\x00keys {s} {s}", .{ k[0..slash], k[slash + 1 ..] }));
            return p.given;
        }
        if (before != 0) return null;
        const replays = if (p.journal) |j| try j.vtable.replaying(j) else false;
        if (p.options.changes and !p.asked and !(p.options.live and replays)) {
            p.asked = true;
            try p.give(try changesCommand(p.a, p.options.changes_of));
            return p.given;
        }
        if (p.names == .wanted and !replays) {
            p.names = .asked;
            return "\x00files";
        }
        if (p.journal) |j| {
            if (try j.vtable.replay(j)) |l| return l;
            try j.vtable.due(j);
        }
        while (true) {
            const own = p.told.items.len > 0;
            if (own) try p.give(p.told.orderedRemove(0));
            const l: []const u8 = if (own) p.given else (p.read() catch return null) orelse return null;
            if (!own and (starts(u8, l, ".echo ") or eql(u8, l, ".echo"))) {
                // (printed once the lines before it are done with: a caller can
                // tell from it where a line's output ends)
                p.put(1, l[@min(6, l.len)..]);
                p.put(1, "\n");
            } else if (starts(u8, l, ".ask ") or starts(u8, l, ".divides ") or eql(u8, l, ".tops")) {
                // (.divides: could the program be divided so? .tops: the largest keys that it has given. Both for servers)
                try p.give(try std.fmt.allocPrint(p.a, "\x00{s}", .{l[1..]}));
                return p.given;
            } else if (try changesLine(p.a, l)) |x| {
                try p.give(x);
                return p.given;
            } else if (eql(u8, std.mem.trim(u8, l, " \t\r"), ".snapshot")) {
                if (p.journal) |j| try j.vtable.snapshot(j) else p.put(2, "raisin: .snapshot needs a journal to keep it in (--journal=FILE): ignored\n");
            } else if (starts(u8, l, ".sent ") and p.journal != null and try p.journal.?.vtable.sent(p.journal.?, l[6..])) {
                // (noted)
            } else if (l.len > 0 and l[0] == 0 and !(p.called != null and isOfGroup(l))) {
                p.put(2, "raisin: a line of standard input starting with a NUL byte: ignored\n");
            } else {
                if (p.journal) |j| try j.vtable.add(j, l);
                return l;
            }
        }
    }

    // The commands that are events of a program that is one group of several, and so lines of the journal: which keys the
    // groups go by, and that this one is divided (divide.zig). Only a server gives them.
    fn isOfGroup(l: []const u8) bool {
        return starts(u8, l, "\x00owns ") or starts(u8, l, "\x00divide ");
    }

    // `.changes a,b`: from now on the changes of those variables only
    // (`.changes`: of all), after their values.
    fn changesLine(a: Allocator, l: []const u8) !?[]u8 {
        if (eql(u8, l, ".changes")) return try changesCommand(a, "");
        const names = after(l, ".changes ") orelse return null;
        for (names) |c| if (!nameList(c)) return null;
        return try changesCommand(a, names);
    }

    fn changesCommand(a: Allocator, names: []const u8) ![]u8 {
        return std.fmt.allocPrint(a, "\x00changes{s}{s}", .{ if (names.len > 0) " " else "", names });
    }

    // Standard input's next line, without "\n" or "\r\n"; null at its end.
    fn read(p: *Plain) !?[]const u8 {
        if (p.called) |c| {
            if (c.next == c.due.items.len) {
                c.due.clearRetainingCapacity();
                c.next = 0;
                return null;
            }
            defer c.next += 1;
            return c.due.items[c.next];
        }
        var searched = p.from;
        while (true) {
            const have = p.input.items;
            const nl = std.mem.indexOfScalarPos(u8, have, searched, '\n');
            if (nl != null or (p.end and have.len > p.from)) {
                const l = have[p.from .. nl orelse have.len];
                p.from = if (nl) |n| n + 1 else have.len;
                return if (l.len > 0 and l[l.len - 1] == '\r') l[0 .. l.len - 1] else l;
            }
            if (p.end) return null;
            if (p.from > 0) {
                std.mem.copyForwards(u8, p.input.items, have[p.from..]);
                p.input.shrinkRetainingCapacity(have.len - p.from);
                p.from = 0;
            }
            searched = p.input.items.len;
            const room = try p.input.addManyAsSlice(p.a, 65536);
            const n = std.c.read(0, room.ptr, room.len);
            p.input.shrinkRetainingCapacity(searched + @as(usize, @intCast(@max(n, 0))));
            if (n == 0) p.end = true;
            if (n < 0) switch (std.posix.errno(n)) {
                .INTR => {},
                .AGAIN => files.wait(0, std.posix.POLL.IN), // non-blocking stdin with nothing yet
                else => return error.InputOutput,
            };
        }
    }
};
