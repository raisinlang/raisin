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

    pub fn read(a: std.mem.Allocator, bytes: []const u8) !Debug {
        var d = Debug{ .bytes = bytes, .ends = &.{} };
        var all = sections(bytes);
        while (all.next()) |s| {
            const base = @intFromPtr(s.body.ptr) - @intFromPtr(bytes.ptr);
            var r = Reader{ .bytes = s.body };
            if (s.id == 2) {
                for (0..r.uint()) |_| {
                    _ = r.take(r.uint());
                    _ = r.take(r.uint());
                    const kind = r.take(1)[0];
                    if (kind != 0) return error.UnknownImport; // (programs import functions only)
                    _ = r.uint();
                    d.imports += 1;
                }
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
        var lo: usize = 0;
        var hi = d.ends.len;
        while (lo < hi) { // the first that ends after it
            const mid = (lo + hi) / 2;
            if (d.ends[mid] <= at) lo = mid + 1 else hi = mid;
        }
        return d.imports + lo;
    }

    pub fn func(d: *const Debug, index: usize) Func {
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

    // The function that the instruction at an offset calls, if it says which.
    fn called(d: *const Debug, at: usize) ?usize {
        if (at + 1 >= d.bytes.len or d.bytes[at] != 0x10) return null;
        var r = Reader{ .bytes = d.bytes, .at = at + 1 };
        return r.uint();
    }
};
