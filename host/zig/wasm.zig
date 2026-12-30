//! What of a compiled module its host reads itself: where its functions are,
//! and the compiler's custom sections (lib/wasm.ray).
//!   raisin.marks  (function index, module offset, tag) for every call that
//!                 may fail, placed right before the call instruction
//!   raisin.pos    per tag: file, line, column, builtin + 1, and for
//!                 method calls the "." line/column (LEB128)
//!   raisin.debug  JSON: files, builtins, funcs (which Wasm functions are
//!                 Starlark frames, and their names)
const std = @import("std");

pub const Reader = struct {
    bytes: []const u8,
    at: usize = 0,

    pub fn uint(r: *Reader) usize {
        var n: usize = 0;
        var shift: u6 = 0;
        while (true) {
            const b = r.bytes[r.at];
            r.at += 1;
            n |= @as(usize, b & 0x7f) << shift;
            if (b & 0x80 == 0) return n;
            shift += 7;
        }
    }

    pub fn take(r: *Reader, n: usize) []const u8 {
        defer r.at += n;
        return r.bytes[r.at..][0..n];
    }
};

pub const Section = struct { id: u8, start: usize, name: []const u8, body: []const u8 };

pub const Sections = struct {
    r: Reader,

    pub fn next(s: *Sections) ?Section {
        if (s.r.at >= s.r.bytes.len) return null;
        const start = s.r.at;
        const id = s.r.take(1)[0];
        const size = s.r.uint();
        if (s.r.at + size > s.r.bytes.len) return null;
        var body = Reader{ .bytes = s.r.take(size) };
        const name = if (id == 0) body.take(body.uint()) else "";
        return .{ .id = id, .start = start, .name = name, .body = body.bytes[body.at..] };
    }
};

pub fn sections(bytes: []const u8) Sections {
    return .{ .r = .{ .bytes = bytes, .at = 8 } }; // past magic and version
}

pub fn custom(bytes: []const u8, name: []const u8) ?[]const u8 {
    var all = sections(bytes);
    while (all.next()) |s| if (s.id == 0 and std.mem.eql(u8, s.name, name)) return s.body;
    return null;
}

/// bytes up to its custom section of that name, or all.
pub fn without(bytes: []const u8, name: []const u8) []const u8 {
    var all = sections(bytes);
    var from: usize = 8;
    while (all.next()) |s| {
        if (s.id == 0 and std.mem.eql(u8, s.name, name)) return bytes[0..from];
        from = @intFromPtr(s.body.ptr) - @intFromPtr(bytes.ptr) + s.body.len;
    }
    return bytes;
}

/// The last section of a program's bytes, but for how it was compiled: the module that it was
/// compiled against (compiler/link.ray).
pub const JOINED = "raisin.base";

/// A program's bytes, as they are run and kept: own, what it was compiled to, with its base.
pub fn joined(a: std.mem.Allocator, own: []const u8, base: []const u8, more: []const u8) ![]const u8 {
    var out: std.Io.Writer.Allocating = try .initCapacity(a, own.len + base.len + more.len + 32);
    try out.writer.writeAll(own);
    try section(&out.writer, JOINED, base);
    try out.writer.writeAll(more);
    return out.written();
}

/// Writes a custom section.
pub fn section(w: *std.Io.Writer, name: []const u8, body: []const u8) !void {
    try w.writeByte(0);
    try w.writeUleb128(1 + name.len + body.len); // (a name is shorter than 128 bytes)
    try w.writeUleb128(name.len);
    try w.writeAll(name);
    try w.writeAll(body);
}

pub const Kind = enum { none, star, hidden, dyn };
pub const Func = struct { kind: Kind = .none, name: []const u8 = "", entry: usize = 0 };
pub const Mark = struct { at: usize, tag: usize };
pub const Pos = struct { file: usize, line: usize, col: usize, builtin: ?usize, dot_line: usize, dot_col: usize };

pub const Debug = struct {
    bytes: []const u8,
    ends: []usize, // of each defined function's body, by index less imports
    imports: usize = 0,
    files: []const []const u8 = &.{},
    builtins: []const []const u8 = &.{},
    funcs: []Func = &.{}, // by function index
    marks: []Mark = &.{}, // of all functions, by where they are
    pos: []Pos = &.{},
    // A program compiled against a base (compiler/link.ray): what is in that
    // has BASE added, offsets and functions alike.
    base: ?*const Debug = null,
    named: []const []const u8 = &.{}, // the functions imported
    imported: []usize = &.{}, // ... which of the base's each is

    pub const BASE = 1 << 31;

    /// Says that d's program was compiled against the module that b is of.
    pub fn against(d: *Debug, a: std.mem.Allocator, b: *const Debug) !void {
        var given: std.StringHashMapUnmanaged(usize) = .empty;
        defer given.deinit(a);
        var all = sections(b.bytes);
        while (all.next()) |s| if (s.id == 7) {
            var r = Reader{ .bytes = s.body };
            for (0..r.uint()) |_| {
                const name = r.take(r.uint());
                const kind = r.take(1)[0];
                const index = r.uint();
                if (kind == 0) try given.put(a, name, index);
            }
        };
        d.imported = try a.alloc(usize, d.named.len);
        for (d.imported, d.named) |*i, name| i.* = (given.get(name) orelse return error.UnknownImport) | BASE;
        d.base = b;
    }

    pub fn read(a: std.mem.Allocator, bytes: []const u8) !Debug {
        var d = Debug{ .bytes = bytes, .ends = &.{} };
        var all = sections(bytes);
        while (all.next()) |s| {
            const base = @intFromPtr(s.body.ptr) - @intFromPtr(bytes.ptr);
            var r = Reader{ .bytes = s.body };
            if (s.id == 2) {
                var functions: std.ArrayList([]const u8) = .empty;
                for (0..r.uint()) |_| {
                    _ = r.take(r.uint());
                    const name = r.take(r.uint());
                    switch (r.take(1)[0]) {
                        0 => {
                            _ = r.uint();
                            try functions.append(a, name);
                        },
                        3 => { // a global: its type, and whether it changes
                            const t = r.take(1)[0];
                            if (t == 0x63 or t == 0x64) _ = r.uint();
                            _ = r.take(1);
                        },
                        4 => { // a tag
                            _ = r.take(1);
                            _ = r.uint();
                        },
                        else => return error.UnknownImport,
                    }
                }
                d.imports = functions.items.len;
                d.named = functions.items;
            } else if (s.id == 10) {
                d.ends = try a.alloc(usize, r.uint());
                for (d.ends) |*end| {
                    _ = r.take(r.uint());
                    end.* = base + r.at;
                }
            } else if (s.id == 0 and std.mem.eql(u8, s.name, "raisin.debug")) {
                try d.names(a, s.body);
            } else if (s.id == 0 and std.mem.eql(u8, s.name, "raisin.marks")) {
                var marks: std.ArrayList(Mark) = .empty;
                for (0..r.uint()) |_| {
                    _ = r.uint(); // (the function: where it is says it too)
                    var at: usize = 0;
                    for (0..r.uint()) |_| {
                        at += r.uint();
                        try marks.append(a, .{ .at = at, .tag = r.uint() });
                    }
                }
                std.mem.sort(Mark, marks.items, {}, struct {
                    fn less(_: void, x: Mark, y: Mark) bool {
                        return x.at < y.at;
                    }
                }.less);
                d.marks = marks.items;
            } else if (s.id == 0 and std.mem.eql(u8, s.name, "raisin.pos")) {
                try d.places(a, s.body);
            }
        }
        return d;
    }

    /// What raisin.pos says.
    pub fn places(d: *Debug, a: std.mem.Allocator, bytes: []const u8) !void {
        var r = Reader{ .bytes = bytes };
        d.pos = try a.alloc(Pos, r.uint());
        for (d.pos) |*p| {
            p.* = .{ .file = r.uint(), .line = r.uint(), .col = r.uint(), .builtin = null, .dot_line = 0, .dot_col = 0 };
            const b = r.uint();
            p.builtin = if (b == 0) null else b - 1;
            p.dot_line = r.uint();
            p.dot_col = r.uint();
        }
    }

    /// What raisin.debug says.
    pub fn names(d: *Debug, a: std.mem.Allocator, json: []const u8) !void {
        const v = try std.json.parseFromSliceLeaky(std.json.Value, a, json, .{});
        d.files = try strings(a, v.object.get("files").?.array.items);
        d.builtins = try strings(a, v.object.get("builtins").?.array.items);
        const list = v.object.get("funcs").?.array.items; // [[index, kind, name, entry], ...]
        var n: usize = 0;
        for (list) |f| n = @max(n, @as(usize, @intCast(f.array.items[0].integer)) + 1);
        d.funcs = try a.alloc(Func, n);
        @memset(d.funcs, .{});
        for (list) |f| {
            const x = f.array.items;
            const kind = x[1].string;
            d.funcs[@intCast(x[0].integer)] = .{
                .kind = if (std.mem.eql(u8, kind, "hidden")) .hidden else if (std.mem.eql(u8, kind, "dyn")) .dyn else .star,
                .name = x[2].string,
                .entry = if (x.len > 3 and x[3] == .integer) @intCast(@max(0, x[3].integer)) else 0,
            };
        }
    }

    fn strings(a: std.mem.Allocator, items: []const std.json.Value) ![]const []const u8 {
        const out = try a.alloc([]const u8, items.len);
        for (out, items) |*o, i| o.* = i.string;
        return out;
    }

    /// The index of the function that has what is at this offset in the module.
    pub fn indexAt(d: *const Debug, at: usize) usize {
        if (at & BASE != 0) return d.base.?.indexAt(at - BASE) | BASE;
        var lo: usize = 0;
        var hi = d.ends.len;
        while (lo < hi) { // the first that ends after it
            const mid = (lo + hi) / 2;
            if (d.ends[mid] <= at) lo = mid + 1 else hi = mid;
        }
        return d.imports + lo;
    }

    pub fn func(d: *const Debug, index: usize) Func {
        if (index & BASE != 0) return d.base.?.func(index - BASE);
        return if (index < d.funcs.len) d.funcs[index] else .{};
    }

    // The markers of a function.
    fn marksOf(d: *const Debug, index: usize) []const Mark {
        const n = index - d.imports;
        const from = d.markFrom(if (n == 0) 0 else d.ends[n - 1]);
        return d.marks[from..d.markFrom(if (n < d.ends.len) d.ends[n] else std.math.maxInt(usize))];
    }

    // The first marker at or after an offset.
    fn markFrom(d: *const Debug, at: usize) usize {
        var lo: usize = 0;
        var hi = d.marks.len;
        while (lo < hi) {
            const mid = (lo + hi) / 2;
            if (d.marks[mid].at < at) lo = mid + 1 else hi = mid;
        }
        return lo;
    }

    /// The tag of a function's call at an offset, of function callee, if that
    /// is known: the last marker there, or before.
    pub fn tagAt(d: *const Debug, index: usize, at: usize, callee: ?usize) ?usize {
        const all = d.marksOf(index);
        var found: ?usize = null;
        // (V8 15 tells the place of another call than the one that is being made
        // for some in optimized code, one before it. If it is a call of another
        // function than the one that is running, the next call of that is meant)
        const wrong = if (callee) |c| if (d.called(at)) |x| x != c else false else false;
        for (all) |m| {
            if (m.at <= at) found = m.tag else if (!wrong) break else if (d.called(m.at) == callee.?) return m.tag;
        }
        return found;
    }

    /// Is a function that is said to call callee, at an offset, not on the
    /// stack at all? V8 15 can take the call that is being made for one before
    /// it, in a function that was inlined where that is (tagAt): then it has
    /// that function there too, at an instruction that doesn't call callee,
    /// which it calls nowhere.
    pub fn misplaced(d: *const Debug, index: usize, at: usize, callee: usize) bool {
        if (index & BASE != 0) return callee & BASE != 0 and d.base.?.misplaced(index - BASE, at - BASE, callee - BASE);
        if (index < d.imports or index - d.imports >= d.ends.len) return false;
        if (at >= d.bytes.len or d.called(at) == callee) return false;
        if (d.bytes[at] > 0x10 and d.bytes[at] <= 0x15) return false; // (a call of a function that is a value)
        const n = index - d.imports;
        // (each byte, as if an instruction began there: to be sure that it doesn't)
        for (if (n == 0) d.ends[0] - @min(d.ends[0], 1 << 16) else d.ends[n - 1]..d.ends[n]) |i| if (d.called(i) == callee) return false;
        return true;
    }

    // The function that the instruction at an offset calls, if it says which.
    fn called(d: *const Debug, at: usize) ?usize {
        if (at + 1 >= d.bytes.len or d.bytes[at] != 0x10) return null;
        var index: usize = 0;
        for (d.bytes[at + 1 .. @min(at + 6, d.bytes.len)], 0..) |b, i| {
            index |= @as(usize, b & 0x7f) << @intCast(7 * i);
            if (b & 0x80 == 0) break;
        }
        return if (index < d.imported.len) d.imported[index] else index;
    }
};
