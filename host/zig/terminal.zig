//! A line typed in a terminal, for repl.zig: edited with the keys that
//! shells have, over as many rows as it takes, with the lines before it (up,
//! down), and text that is pasted taken as a whole ("bracketed paste").
const std = @import("std");
const files = @import("files.zig");

const c = std.c;
const eql = std.mem.eql;

/// What makes the lines to type of text that was pasted.
pub const Pasted = struct { context: *anyopaque, of: *const fn (*anyopaque, []const u8) anyerror![]const u8 };

var before: c.termios = undefined; // how the terminal was
var own: [*:0]const u8 = undefined; // a file that goes when a signal ends the process

const Key = union(enum) {
    text: []const u8,
    paste: []const u8,
    enter,
    end, // of the input
    interrupt,
    left,
    right,
    word_left,
    word_right,
    home,
    last,
    up,
    down,
    back,
    delete,
    end_or_delete, // Ctrl-D
    cut_before,
    cut_after,
    cut_word,
    cut_next_word,
    clear,
    other,
};

pub const Terminal = struct {
    a: std.mem.Allocator,
    pasted: Pasted,
    raw: c.termios,
    text: std.ArrayList(u8) = .empty, // the line
    at: usize = 0, // the cursor, in text
    prompt: []const u8 = "",
    row: usize = 0, // the cursor's, below the row that the prompt is in
    old: std.ArrayList([]const u8) = .empty, // lines typed before
    ready: std.ArrayList([]const u8) = .empty, // lines pasted, not yet given
    rest: ?[]const u8 = null, // and what was pasted after the last of them
    kept: [4096]u8 = undefined, // bytes typed
    from: usize = 0,
    to: usize = 0,
    returned: bool = false, // was the last byte pasted a "\r"?

    pub fn start(a: std.mem.Allocator, pasted: Pasted, file: [:0]const u8) !Terminal {
        own = file.ptr;
        if (c.tcgetattr(0, &before) != 0) return error.NotATerminal;
        var raw = before;
        raw.lflag.ECHO = false;
        raw.lflag.ICANON = false;
        raw.lflag.IEXTEN = false;
        raw.iflag.ICRNL = false;
        raw.iflag.IXON = false;
        raw.cc[@intFromEnum(c.V.MIN)] = 1;
        raw.cc[@intFromEnum(c.V.TIME)] = 0;
        const t = Terminal{ .a = a, .pasted = pasted, .raw = raw };
        // (while a program runs, Ctrl-C ends all)
        const end = std.posix.Sigaction{ .handler = .{ .handler = ended }, .mask = std.posix.sigemptyset(), .flags = 0 };
        std.posix.sigaction(.INT, &end, null);
        std.posix.sigaction(.TERM, &end, null);
        t.mode(true);
        files.put(1, "\x1b[?2004h");
        return t;
    }

    pub fn stop(_: *Terminal) void {
        files.put(1, "\x1b[?2004l");
        _ = c.tcsetattr(0, .DRAIN, &before);
    }

    fn ended(signal: c.SIG) callconv(.c) void {
        _ = c.write(1, "\x1b[?2004l\n", 9);
        _ = c.tcsetattr(0, .NOW, &before);
        _ = c.unlink(own);
        c._exit(128 + @as(c_int, @intCast(@intFromEnum(signal))));
    }

    // signals: does Ctrl-C end the process?
    fn mode(t: *const Terminal, signals: bool) void {
        var now = t.raw;
        now.lflag.ISIG = signals;
        _ = c.tcsetattr(0, .DRAIN, &now);
    }

    /// The next line, which begins with indent; null at the end of the input.
    /// It lasts until the next.
    pub fn line(t: *Terminal, prompt: []const u8, indent: []const u8) !?[]const u8 {
        t.prompt = prompt;
        t.text.clearRetainingCapacity();
        t.row = 0;
        if (t.ready.items.len > 0) {
            try t.text.appendSlice(t.a, t.ready.orderedRemove(0));
            return try t.entered();
        }
        try t.text.appendSlice(t.a, t.rest orelse indent);
        t.rest = null;
        t.at = t.text.items.len;
        t.mode(false);
        defer t.mode(true);
        var past = t.old.items.len; // which line is shown: this one is after the old ones
        var new: []const u8 = "";
        while (true) {
            try t.show();
            switch (try t.key()) {
                .text => |s| {
                    try t.text.insertSlice(t.a, t.at, s);
                    t.at += s.len;
                },
                .paste => |s| if (try t.paste(s)) return try t.entered(),
                .enter => return try t.entered(),
                .interrupt, .end => return null,
                .end_or_delete => {
                    if (t.text.items.len == 0) return null;
                    try t.cut(t.at, t.after(t.at));
                },
                .left => t.at = t.ahead(t.at),
                .right => t.at = t.after(t.at),
                .word_left => t.at = t.wordAhead(),
                .word_right => t.at = t.wordAfter(),
                .home => t.at = 0,
                .last => t.at = t.text.items.len,
                .up, .down => |_, k| {
                    if (if (k == .up) past == 0 else past == t.old.items.len) continue;
                    if (past == t.old.items.len) new = try t.a.dupe(u8, t.text.items);
                    past = if (k == .up) past - 1 else past + 1;
                    t.text.clearRetainingCapacity();
                    try t.text.appendSlice(t.a, if (past == t.old.items.len) new else t.old.items[past]);
                    t.at = t.text.items.len;
                },
                .back => try t.cut(t.ahead(t.at), t.at),
                .delete => try t.cut(t.at, t.after(t.at)),
                .cut_before => try t.cut(0, t.at),
                .cut_after => try t.cut(t.at, t.text.items.len),
                .cut_word => try t.cut(t.wordAhead(), t.at),
                .cut_next_word => try t.cut(t.at, t.wordAfter()),
                .clear => {
                    files.put(1, "\x1b[H\x1b[2J");
                    t.row = 0;
                },
                .other => {},
            }
        }
    }

    /// What was typed last, over several lines, is run as other text: that is shown in its place.
    pub fn instead(t: *Terminal, was: []const u8, held: []const u8) !void {
        const columns = width();
        var out: std.ArrayList(u8) = .empty;
        defer out.deinit(t.a);
        var rows: usize = 0;
        var lines = std.mem.splitScalar(u8, was, '\n');
        while (lines.next()) |l| rows += 1 + (4 + cells(l) -| 1) / columns;
        try out.print(t.a, "\x1b[{d}A\r\x1b[J", .{rows});
        lines = std.mem.splitScalar(u8, held, '\n');
        var prompt: []const u8 = ">>> ";
        while (lines.next()) |l| {
            try out.print(t.a, "{s}{s}\n", .{ prompt, l });
            prompt = "... ";
        }
        files.put(1, out.items);
    }

    fn entered(t: *Terminal) ![]const u8 {
        t.at = t.text.items.len;
        try t.show();
        files.put(1, "\n");
        const l = t.text.items;
        const same = t.old.items.len > 0 and eql(u8, t.old.items[t.old.items.len - 1], l);
        if (std.mem.trim(u8, l, " \t").len > 0 and !same) try t.old.append(t.a, try t.a.dupe(u8, l));
        return l;
    }

    // Puts text in at the cursor: true if that ends the line.
    fn paste(t: *Terminal, s: []const u8) !bool {
        const several = std.mem.indexOfScalar(u8, s, '\n') != null;
        const ahead_ = t.text.items[0..t.at];
        // (lines pasted have their own indentation: not after the block's)
        const first = if (several and std.mem.trim(u8, ahead_, " \t").len == 0) "" else ahead_;
        const all = try std.mem.concat(t.a, u8, &.{ first, try t.pasted.of(t.pasted.context, s), t.text.items[t.at..] });
        const left = t.text.items.len - t.at;
        const n = std.mem.lastIndexOfScalar(u8, all, '\n') orelse {
            t.text.clearRetainingCapacity();
            try t.text.appendSlice(t.a, all);
            t.at = all.len - left;
            return false;
        };
        var lines = std.mem.splitScalar(u8, all[0..n], '\n');
        const one = lines.first();
        while (lines.next()) |l| try t.ready.append(t.a, l);
        t.rest = all[n + 1 ..];
        t.text.clearRetainingCapacity();
        try t.text.appendSlice(t.a, one);
        return true;
    }

    fn cut(t: *Terminal, from: usize, to: usize) !void {
        t.text.replaceRangeAssumeCapacity(from, to - from, "");
        t.at = from;
    }

    fn ahead(t: *Terminal, at: usize) usize {
        var i = at;
        while (i > 0) {
            i -= 1;
            if (t.text.items[i] & 0xc0 != 0x80) break;
        }
        return i;
    }

    fn after(t: *Terminal, at: usize) usize {
        var i = at;
        while (i < t.text.items.len) {
            i += 1;
            if (i == t.text.items.len or t.text.items[i] & 0xc0 != 0x80) break;
        }
        return i;
    }

    fn inWord(b: u8) bool {
        return std.ascii.isAlphanumeric(b) or b == '_' or b >= 0x80;
    }

    fn wordAhead(t: *Terminal) usize {
        var i = t.at;
        while (i > 0 and !inWord(t.text.items[i - 1])) i -= 1;
        while (i > 0 and inWord(t.text.items[i - 1])) i -= 1;
        return i;
    }

    fn wordAfter(t: *Terminal) usize {
        var i = t.at;
        while (i < t.text.items.len and !inWord(t.text.items[i])) i += 1;
        while (i < t.text.items.len and inWord(t.text.items[i])) i += 1;
        return i;
    }

    // ---- what is shown

    fn show(t: *Terminal) !void {
        const columns = width();
        var out: std.ArrayList(u8) = .empty;
        defer out.deinit(t.a);
        if (t.row > 0) try out.print(t.a, "\x1b[{d}A", .{t.row});
        try out.appendSlice(t.a, "\r\x1b[J");
        try out.appendSlice(t.a, t.prompt);
        for (t.text.items) |b| if (b == '\t') try out.appendSlice(t.a, TAB) else if (b >= ' ') try out.append(t.a, b);
        const whole = t.prompt.len + cells(t.text.items);
        // (at the end of a row the terminal waits for more, and only then goes to the next)
        if (whole % columns == 0) try out.appendSlice(t.a, "\r\n");
        const here = t.prompt.len + cells(t.text.items[0..t.at]);
        const up = whole / columns - here / columns;
        if (up > 0) try out.print(t.a, "\x1b[{d}A", .{up});
        try out.append(t.a, '\r');
        if (here % columns > 0) try out.print(t.a, "\x1b[{d}C", .{here % columns});
        t.row = here / columns;
        files.put(1, out.items);
    }

    // ---- what is typed

    fn byte(t: *Terminal) ?u8 {
        while (t.from == t.to) {
            const n = c.read(0, &t.kept, t.kept.len);
            if (n < 0 and std.posix.errno(n) == .INTR) continue;
            if (n <= 0) return null;
            t.from = 0;
            t.to = @intCast(n);
        }
        defer t.from += 1;
        return t.kept[t.from];
    }

    // Is there more, within 50 ms? (An escape alone is a key too.)
    fn follows(t: *Terminal) bool {
        if (t.from < t.to) return true;
        var p = [1]std.posix.pollfd{.{ .fd = 0, .events = std.posix.POLL.IN, .revents = 0 }};
        return c.poll(&p, 1, 50) > 0;
    }

    var typed: [4]u8 = undefined;

    fn key(t: *Terminal) !Key {
        const b = t.byte() orelse return .end;
        return switch (b) {
            '\r', '\n' => .enter,
            1 => .home,
            2 => .left,
            3 => .interrupt,
            4 => .end_or_delete,
            5 => .last,
            6 => .right,
            8, 127 => .back,
            11 => .cut_after,
            12 => .clear,
            14 => .down,
            16 => .up,
            21 => .cut_before,
            23 => .cut_word,
            27 => t.escape(),
            '\t', ' '...126 => blk: {
                typed[0] = b;
                break :blk .{ .text = typed[0..1] };
            },
            0x80...0xff => blk: {
                const n = std.unicode.utf8ByteSequenceLength(b) catch break :blk .other;
                typed[0] = b;
                for (typed[1..n]) |*x| x.* = t.byte() orelse return .end;
                break :blk if (std.unicode.utf8ValidateSlice(typed[0..n])) .{ .text = typed[0..n] } else .other;
            },
            else => .other,
        };
    }

    fn escape(t: *Terminal) !Key {
        if (!t.follows()) return .other;
        const kind = t.byte() orelse return .end;
        switch (kind) {
            'b' => return .word_left,
            'f' => return .word_right,
            'd' => return .cut_next_word,
            8, 127 => return .cut_word,
            '[', 'O' => {},
            else => return .other,
        }
        var numbers: [16]u8 = undefined;
        var n: usize = 0;
        const last = while (true) {
            const b = t.byte() orelse return .end;
            if (b >= 0x40 and b <= 0x7e) break b;
            if (n < numbers.len) {
                numbers[n] = b;
                n += 1;
            }
        };
        const number = numbers[0..n];
        const by_word = std.mem.endsWith(u8, number, ";5") or std.mem.endsWith(u8, number, ";3");
        switch (last) {
            'A' => return .up,
            'B' => return .down,
            'C' => return if (by_word) .word_right else .right,
            'D' => return if (by_word) .word_left else .left,
            'H' => return .home,
            'F' => return .last,
            '~' => {},
            else => return .other,
        }
        if (eql(u8, number, "1") or eql(u8, number, "7")) return .home;
        if (eql(u8, number, "4") or eql(u8, number, "8")) return .last;
        if (eql(u8, number, "3")) return .delete;
        if (!eql(u8, number, "200")) return .other;
        var all: std.ArrayList(u8) = .empty;
        const END = "\x1b[201~";
        while (!std.mem.endsWith(u8, all.items, END)) {
            const b = t.byte() orelse return .end;
            // (a line ends with "\r", or in some terminals "\r\n")
            if (b == '\n' and all.items.len > 0 and all.items[all.items.len - 1] == '\n') {
                if (t.returned) {
                    t.returned = false;
                    continue;
                }
            }
            t.returned = b == '\r';
            try all.append(t.a, if (b == '\r') '\n' else b);
        }
        return .{ .paste = all.items[0 .. all.items.len - END.len] };
    }
};

const TAB = "    ";

fn width() usize {
    var size: std.posix.winsize = undefined;
    const got = c.ioctl(1, @intCast(std.posix.T.IOCGWINSZ), &size);
    return if (got == 0 and size.col > 0) size.col else 80;
}

/// How many columns s takes.
fn cells(s: []const u8) usize {
    var n: usize = 0;
    var i: usize = 0;
    while (i < s.len) {
        const len = std.unicode.utf8ByteSequenceLength(s[i]) catch 1;
        const point = if (i + len <= s.len) std.unicode.utf8Decode(s[i..][0..len]) catch s[i] else s[i];
        n += if (point == '\t') TAB.len else wide(point);
        i += len;
    }
    return n;
}

fn wide(p: u21) usize {
    return switch (p) {
        0...31, 127 => 0,
        0x300...0x36f, 0x200b...0x200f, 0xfe00...0xfe0f => 0, // (they join the one before)
        0x1100...0x115f, 0x2e80...0xa4cf, 0xac00...0xd7a3, 0xf900...0xfaff, 0xfe30...0xfe6f, 0xff00...0xff60, 0xffe0...0xffe6, 0x1f300...0x1faff, 0x20000...0x3fffd => 2,
        else => 1,
    };
}

test cells {
    try std.testing.expectEqual(5, cells("abcde"));
    try std.testing.expectEqual(4, cells("aé語"));
    try std.testing.expectEqual(5, cells("\tx"));
}
