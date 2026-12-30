//! Protocol buffers for the server's gRPC (grpc.zig): messages of the types in a
//! descriptor set, from bytes to the program's values as its input has them,
//! and from values as JSON to bytes. As host/zig/grpc.zig's fields and
//! toMessage. (A program's own `proto` module is lib/proto.ray.)
const std = @import("std");

const Allocator = std.mem.Allocator;
const Value = std.json.Value;
const eql = std.mem.eql;

pub const Kind = enum(u8) { double = 1, float, int64, uint64, int32, fixed64, fixed32, bool, string, group, message, bytes, uint32, @"enum", sfixed32, sfixed64, sint32, sint64 };

pub const Field = struct {
    name: []const u8 = "",
    number: u32 = 0,
    kind: Kind = .int32,
    repeated: bool = false,
    @"packed": ?bool = null,
    type_name: []const u8 = "",
    message: ?*Message = null,
    @"enum": ?*Enum = null,
    oneof: ?u32 = null,
    optional: bool = false, // proto3's
    default: []const u8 = "",
};

pub const Message = struct {
    name: []const u8 = "", // with its package
    fields: []Field = &.{},
    oneofs: []const []const u8 = &.{},
    map: bool = false, // is it a map's entry?
    proto3: bool = false,

    fn find(m: *const Message, name: []const u8) ?usize {
        for (m.fields, 0..) |f, i| if (eql(u8, f.name, name)) return i;
        return null;
    }

    /// The oneof that a field is a member of (not that of an `optional` one, which no one wrote).
    fn oneofOf(f: *const Field) ?u32 {
        return if (f.optional) null else f.oneof;
    }
};

pub const Enum = struct { name: []const u8 = "", values: []const struct { name: []const u8, number: i32 } = &.{} };

pub const Method = struct {
    name: []const u8,
    path: []const u8,
    service: []const u8,
    input: *Message,
    output: *Message,
    streaming: bool, // the answer is a stream
    client_streaming: bool, // the request is
};

const Reader = struct {
    data: []const u8,
    at: usize = 0,

    fn varint(r: *Reader) !u64 {
        var v: u64 = 0;
        for (0..10) |i| {
            if (r.at == r.data.len) return error.Truncated;
            const b = r.data[r.at];
            r.at += 1;
            if (i == 9 and b > 1) return error.Invalid;
            v |= @as(u64, b & 127) << @intCast(7 * i);
            if (b < 128) return v;
        }
        return error.Invalid;
    }

    fn take(r: *Reader, n: u64) ![]const u8 {
        if (n > r.data.len - r.at) return error.Truncated;
        defer r.at += @intCast(n);
        return r.data[r.at..][0..@intCast(n)];
    }

    const Part = struct { number: u32, wire: u3, v: u64 = 0, bytes: []const u8 = "" };

    /// A group's bytes are what is between its marks.
    fn next(r: *Reader) error{ Truncated, Invalid }!?Part {
        if (r.at == r.data.len) return null;
        const tag = try r.varint();
        const number = tag >> 3;
        if (number == 0 or number >= 1 << 29) return error.Invalid;
        var x = Part{ .number = @intCast(number), .wire = @intCast(tag & 7) };
        switch (x.wire) {
            0 => x.v = try r.varint(),
            1 => x.v = std.mem.readInt(u64, (try r.take(8))[0..8], .little),
            2 => x.bytes = try r.take(try r.varint()),
            5 => x.v = std.mem.readInt(u32, (try r.take(4))[0..4], .little),
            3 => {
                const from = r.at;
                var depth: usize = 1;
                while (true) {
                    const before = r.at;
                    const t = try r.varint();
                    switch (t & 7) {
                        0 => _ = try r.varint(),
                        1 => _ = try r.take(8),
                        2 => _ = try r.take(try r.varint()),
                        5 => _ = try r.take(4),
                        3 => depth += 1,
                        4 => {
                            depth -= 1;
                            if (depth == 0) {
                                if (t >> 3 != number) return error.Invalid;
                                x.bytes = r.data[from..before];
                                return x;
                            }
                        },
                        else => return error.Invalid,
                    }
                }
            },
            else => return error.Invalid,
        }
        return x;
    }
};

// ---- the types

pub const Pool = struct {
    methods: []Method, // by path

    const Building = struct {
        a: Allocator,
        messages: std.StringHashMapUnmanaged(*Message) = .empty,
        enums: std.StringHashMapUnmanaged(*Enum) = .empty,
        services: std.ArrayList(struct { package: []const u8, bytes: []const u8 }) = .empty,

        fn full(b: *Building, scope: []const u8, name: []const u8) ![]const u8 {
            return if (scope.len == 0) name else std.fmt.allocPrint(b.a, "{s}.{s}", .{ scope, name });
        }

        fn file(b: *Building, data: []const u8) !void {
            var package: []const u8 = "";
            var proto3 = false;
            var r = Reader{ .data = data };
            while (try r.next()) |x| switch (x.number) {
                2 => package = x.bytes,
                // (an edition is as proto3 where it matters here: strings are UTF-8, lists packed)
                12 => proto3 = !eql(u8, x.bytes, "proto2"),
                else => {},
            };
            r.at = 0;
            while (try r.next()) |x| switch (x.number) {
                4 => try b.message(package, x.bytes, proto3),
                5 => try b.@"enum"(package, x.bytes),
                6 => try b.services.append(b.a, .{ .package = package, .bytes = x.bytes }),
                else => {},
            };
        }

        fn message(b: *Building, scope: []const u8, data: []const u8, proto3: bool) !void {
            const m = try b.a.create(Message);
            m.* = .{ .proto3 = proto3 };
            var r = Reader{ .data = data };
            while (try r.next()) |x| if (x.number == 1) {
                m.name = try b.full(scope, x.bytes);
            };
            var all: std.ArrayList(Field) = .empty;
            var oneofs: std.ArrayList([]const u8) = .empty;
            r.at = 0;
            while (try r.next()) |x| switch (x.number) {
                2 => try all.append(b.a, try field(x.bytes)),
                3 => try b.message(m.name, x.bytes, proto3),
                4 => try b.@"enum"(m.name, x.bytes),
                7 => {
                    var o = Reader{ .data = x.bytes };
                    while (try o.next()) |y| m.map = m.map or y.number == 7 and y.v != 0;
                },
                8 => {
                    var o = Reader{ .data = x.bytes };
                    while (try o.next()) |y| if (y.number == 1) try oneofs.append(b.a, y.bytes);
                },
                else => {},
            };
            m.fields = all.items;
            m.oneofs = oneofs.items;
            for (m.fields) |f| if (f.oneof) |o| if (o >= m.oneofs.len) return error.Invalid;
            try b.messages.put(b.a, m.name, m);
        }

        fn field(data: []const u8) !Field {
            var f = Field{};
            var r = Reader{ .data = data };
            while (try r.next()) |x| switch (x.number) {
                1 => f.name = x.bytes,
                3 => f.number = std.math.cast(u32, x.v) orelse return error.Invalid,
                4 => f.repeated = x.v == 3,
                5 => f.kind = std.enums.fromInt(Kind, x.v) orelse return error.Invalid,
                6 => f.type_name = std.mem.trimStart(u8, x.bytes, "."),
                7 => f.default = x.bytes,
                8 => {
                    var o = Reader{ .data = x.bytes };
                    while (try o.next()) |y| if (y.number == 2) {
                        f.@"packed" = y.v != 0;
                    };
                },
                9 => f.oneof = std.math.cast(u32, x.v) orelse return error.Invalid,
                17 => f.optional = x.v != 0,
                else => {},
            };
            return f;
        }

        fn @"enum"(b: *Building, scope: []const u8, data: []const u8) !void {
            const e = try b.a.create(Enum);
            var values: std.ArrayList(std.meta.Elem(@FieldType(Enum, "values"))) = .empty;
            var r = Reader{ .data = data };
            while (try r.next()) |x| switch (x.number) {
                1 => e.name = try b.full(scope, x.bytes),
                2 => {
                    var name: []const u8 = "";
                    var number: i32 = 0;
                    var o = Reader{ .data = x.bytes };
                    while (try o.next()) |y| {
                        if (y.number == 1) name = y.bytes;
                        if (y.number == 2) number = @truncate(@as(i64, @bitCast(y.v)));
                    }
                    try values.append(b.a, .{ .name = name, .number = number });
                },
                else => {},
            };
            e.values = values.items;
            try b.enums.put(b.a, e.name, e);
        }
    };

    /// Of a binary FileDescriptorSet, whose bytes stay where they are.
    pub fn init(a: Allocator, data: []const u8) !Pool {
        var b = Building{ .a = a };
        var r = Reader{ .data = data };
        while (try r.next()) |x| if (x.number == 1) try b.file(x.bytes);
        var it = b.messages.valueIterator();
        while (it.next()) |m| for (m.*.fields) |*f| switch (f.kind) {
            .message, .group => f.message = b.messages.get(f.type_name) orelse return error.Invalid,
            .@"enum" => f.@"enum" = b.enums.get(f.type_name) orelse return error.Invalid,
            else => {},
        };
        it = b.messages.valueIterator();
        while (it.next()) |m| if (m.*.map) for ([_]u32{ 1, 2 }) |n| {
            if (m.*.fields.len != 2 or m.*.fields[n - 1].number != n) return error.Invalid;
        };
        var methods: std.ArrayList(Method) = .empty;
        for (b.services.items) |s| {
            var name: []const u8 = "";
            r = .{ .data = s.bytes };
            while (try r.next()) |x| if (x.number == 1) {
                name = try b.full(s.package, x.bytes);
            };
            r.at = 0;
            while (try r.next()) |x| if (x.number == 2) {
                var m = Method{ .name = "", .path = "", .service = name, .input = undefined, .output = undefined, .streaming = false, .client_streaming = false };
                var found: u2 = 0;
                var o = Reader{ .data = x.bytes };
                while (try o.next()) |y| switch (y.number) {
                    1 => m.name = y.bytes,
                    2, 3 => {
                        const t = b.messages.get(std.mem.trimStart(u8, y.bytes, ".")) orelse return error.Invalid;
                        if (y.number == 2) m.input = t else m.output = t;
                        found |= if (y.number == 2) 1 else 2;
                    },
                    5 => m.client_streaming = y.v != 0,
                    6 => m.streaming = y.v != 0,
                    else => {},
                };
                if (found != 3) return error.Invalid;
                m.path = try std.fmt.allocPrint(a, "/{s}/{s}", .{ name, m.name });
                try methods.append(a, m);
            };
        }
        std.mem.sort(Method, methods.items, {}, struct {
            fn less(_: void, x: Method, y: Method) bool {
                return std.mem.lessThan(u8, x.path, y.path);
            }
        }.less);
        return .{ .methods = methods.items };
    }
};

// ---- bytes to the program's values

const Item = union(enum) { n: u64, bytes: []const u8, message: *Parsed };

const Parsed = struct {
    of: *const Message,
    has: []std.ArrayList(Item), // of each field: none, one, or a list's

    fn init(a: Allocator, m: *const Message) !*Parsed {
        const p = try a.create(Parsed);
        p.* = .{ .of = m, .has = try a.alloc(std.ArrayList(Item), m.fields.len) };
        @memset(p.has, .empty);
        return p;
    }

    fn read(p: *Parsed, a: Allocator, data: []const u8, depth: u32) error{ Truncated, Invalid, Encoding, Deep, OutOfMemory }!void {
        if (depth > 100) return error.Deep;
        var r = Reader{ .data = data };
        while (try r.next()) |x| {
            const i = for (p.of.fields, 0..) |f, i| {
                if (f.number == x.number) break i;
            } else continue;
            const f = &p.of.fields[i];
            const wire = wireOf(f.kind);
            if (x.wire == 2 and wire != 2 and wire != 3 and f.repeated) { // packed
                var all = Reader{ .data = x.bytes };
                while (all.at < all.data.len) try p.has[i].append(a, .{ .n = switch (wire) {
                    0 => try all.varint(),
                    1 => std.mem.readInt(u64, (try all.take(8))[0..8], .little),
                    else => std.mem.readInt(u32, (try all.take(4))[0..4], .little),
                } });
                continue;
            }
            if (x.wire != wire) continue; // (an unknown field, as it is of another type)
            const item: Item = switch (f.kind) {
                .message, .group => blk: {
                    const n = p.has[i].items.len;
                    const to = if (!f.repeated and n > 0) p.has[i].items[0].message else try init(a, f.message.?);
                    try to.read(a, x.bytes, depth + 1);
                    break :blk .{ .message = to };
                },
                .string => blk: {
                    if (p.of.proto3 and !std.unicode.utf8ValidateSlice(x.bytes)) return error.Encoding;
                    break :blk .{ .bytes = x.bytes };
                },
                .bytes => .{ .bytes = x.bytes },
                else => .{ .n = x.v },
            };
            if (!f.repeated) {
                p.has[i].clearRetainingCapacity();
                if (Message.oneofOf(f)) |o| for (p.of.fields, 0..) |g, k| if (g.oneof == o) p.has[k].clearRetainingCapacity();
            }
            try p.has[i].append(a, item);
        }
    }

    // Is field i there, as far as that can be told?
    fn set(p: *const Parsed, i: usize) bool {
        const f = &p.of.fields[i];
        if (p.has[i].items.len == 0) return false;
        if (f.repeated or !p.of.proto3 or f.oneof != null or f.kind == .message or f.kind == .group) return true;
        return switch (p.has[i].items[0]) {
            .n => |n| n != 0,
            .bytes => |b| b.len > 0,
            .message => true,
        };
    }
};

fn wireOf(k: Kind) u3 {
    return switch (k) {
        .double, .fixed64, .sfixed64 => 1,
        .float, .fixed32, .sfixed32 => 5,
        .string, .bytes, .message => 2,
        .group => 3,
        else => 0,
    };
}

pub const Pair = struct { []const u8, []const u8 };

/// A message as the fields of a struct: each value is written as the
/// program's input has it. Every field is there but a message, and an
/// `optional` one, that isn't set. A oneof is one field, a case named as the
/// member that is set (.email("a@b.com")), or None. A field id that is 0 is
/// left out too, as one the sender didn't give.
pub fn fields(a: Allocator, m: *const Message, data: []const u8) ![]Pair {
    const p = try Parsed.init(a, m);
    try p.read(a, data, 0);
    var out: std.ArrayList(Pair) = .empty;
    try eachField(a, p, true, &out);
    return out.items;
}

/// What these fields of a message are, as text that a form would have ("" or 0 if one isn't set).
/// None of them is repeated, or a message.
pub fn plain(a: Allocator, m: *const Message, data: []const u8, which: []const *const Field) ![]const []const u8 {
    const p = try Parsed.init(a, m);
    try p.read(a, data, 0);
    const out = try a.alloc([]const u8, which.len);
    for (out, which) |*to, f| {
        const has = p.has[(@intFromPtr(f) - @intFromPtr(m.fields.ptr)) / @sizeOf(Field)].items;
        const x = if (has.len > 0) has[0] else try byDefault(a, f);
        to.* = switch (f.kind) {
            .string, .bytes => x.bytes,
            .bool => if (x.n != 0) "true" else "false",
            .@"enum" => try std.fmt.allocPrint(a, "{d}", .{@as(i32, @truncate(@as(i64, @bitCast(x.n))))}),
            else => blk: {
                var text: std.Io.Writer.Allocating = .init(a);
                try source(a, f, m, x, &text.writer);
                break :blk text.written();
            },
        };
    }
    return out;
}

fn eachField(a: Allocator, p: *const Parsed, top: bool, out: *std.ArrayList(Pair)) error{OutOfMemory}!void {
    const all = p.of.fields;
    for (all, 0..) |*f, i| {
        var text: std.Io.Writer.Allocating = .init(a);
        if (Message.oneofOf(f)) |o| {
            for (all[0..i]) |g| {
                if (Message.oneofOf(&g) == o) break;
            } else {
                for (all, 0..) |*g, k| {
                    if (Message.oneofOf(g) != o or p.has[k].items.len == 0) continue;
                    text.writer.print(".{s}(", .{g.name}) catch return error.OutOfMemory;
                    try source(a, g, p.of, p.has[k].items[0], &text.writer);
                    text.writer.writeByte(')') catch return error.OutOfMemory;
                    break;
                } else text.writer.writeAll("None") catch return error.OutOfMemory;
                try out.append(a, .{ p.of.oneofs[o], text.written() });
            }
            continue;
        }
        const has = p.has[i].items.len > 0;
        if (!f.repeated and !has and (f.kind == .message or f.kind == .group or f.oneof != null)) continue;
        if (top and eql(u8, f.name, "id") and !p.set(i)) continue;
        sourceOf(a, p, i, &text.writer) catch return error.OutOfMemory;
        try out.append(a, .{ f.name, text.written() });
    }
}

fn sourceOf(a: Allocator, p: *const Parsed, i: usize, w: *std.Io.Writer) !void {
    const f = &p.of.fields[i];
    const items = p.has[i].items;
    if (!f.repeated) return source(a, f, p.of, if (items.len > 0) items[0] else try byDefault(a, f), w);
    try w.writeByte('[');
    if (f.message != null and f.message.?.map) {
        // (a list of struct(key, value), by key as written: the input has no dicts; the last of a key goes)
        const entry = f.message.?;
        var by: std.StringArrayHashMapUnmanaged([]const u8) = .empty;
        for (items) |x| {
            var texts: [2][]const u8 = undefined;
            for (&texts, 0..) |*t, k| {
                var text: std.Io.Writer.Allocating = .init(a);
                const has = x.message.has[k].items;
                try source(a, &entry.fields[k], entry, if (has.len > 0) has[0] else if (entry.fields[k].message) |m| .{ .message = try .init(a, m) } else try byDefault(a, &entry.fields[k]), &text.writer);
                t.* = text.written();
            }
            try by.put(a, texts[0], texts[1]);
        }
        const keys = try a.dupe([]const u8, by.keys());
        std.mem.sort([]const u8, keys, {}, struct {
            fn less(_: void, x: []const u8, y: []const u8) bool {
                return std.mem.lessThan(u8, x, y);
            }
        }.less);
        for (keys, 0..) |k, n| try w.print("{s}struct(key = {s}, value = {s})", .{ if (n > 0) ", " else "", k, by.get(k).? });
    } else for (items, 0..) |x, n| {
        if (n > 0) try w.writeAll(", ");
        try source(a, f, p.of, x, w);
    }
    try w.writeByte(']');
}

// (proto2's; else 0, "" or an enum's first)
fn byDefault(a: Allocator, f: *const Field) !Item {
    const d = f.default;
    return switch (f.kind) {
        .string => .{ .bytes = d },
        .bytes => .{ .bytes = unescaped(a, d) catch d },
        .bool => .{ .n = @intFromBool(eql(u8, d, "true")) },
        .@"enum" => .{ .n = for (f.@"enum".?.values) |v| {
            if (d.len == 0 or eql(u8, d, v.name)) break @bitCast(@as(i64, v.number));
        } else 0 },
        .double => .{ .n = @bitCast(std.fmt.parseFloat(f64, if (d.len > 0) d else "0") catch 0) },
        .float => .{ .n = @as(u32, @bitCast(std.fmt.parseFloat(f32, if (d.len > 0) d else "0") catch 0)) },
        .uint32, .uint64, .fixed32, .fixed64 => .{ .n = std.fmt.parseInt(u64, d, 10) catch 0 },
        .sint32, .sint64 => .{ .n = zigzag(std.fmt.parseInt(i64, d, 10) catch 0) },
        else => .{ .n = @bitCast(std.fmt.parseInt(i64, d, 10) catch 0) },
    };
}

fn unescaped(a: Allocator, s: []const u8) ![]const u8 { // (as protoc writes bytes: \ooo)
    var out: std.ArrayList(u8) = .empty;
    var i: usize = 0;
    while (i < s.len) : (i += 1) {
        if (s[i] != '\\' or i + 1 == s.len) {
            try out.append(a, s[i]);
            continue;
        }
        i += 1;
        if (std.ascii.isDigit(s[i]) and i + 2 < s.len) {
            try out.append(a, try std.fmt.parseInt(u8, s[i..][0..3], 8));
            i += 2;
        } else try out.append(a, switch (s[i]) {
            'n' => '\n',
            'r' => '\r',
            't' => '\t',
            else => |b| b,
        });
    }
    return out.items;
}

fn zigzag(v: i64) u64 {
    return @bitCast((v << 1) ^ (v >> 63));
}

fn unzigzag(n: u64) i64 {
    return @bitCast((n >> 1) ^ (0 -% (n & 1)));
}

fn source(a: Allocator, f: *const Field, m: *const Message, x: Item, w: *std.Io.Writer) error{OutOfMemory}!void {
    sourceTo(a, f, m, x, w) catch return error.OutOfMemory;
}

fn sourceTo(a: Allocator, f: *const Field, _: *const Message, x: Item, w: *std.Io.Writer) !void {
    switch (f.kind) {
        .bool => try w.writeAll(if (x.n != 0) "True" else "False"),
        .int32, .sfixed32 => try w.print("{d}", .{@as(i32, @bitCast(@as(u32, @truncate(x.n))))}),
        .int64, .sfixed64 => try w.print("{d}", .{@as(i64, @bitCast(x.n))}),
        .sint32 => try w.print("{d}", .{unzigzag(@as(u32, @truncate(x.n)))}),
        .sint64 => try w.print("{d}", .{unzigzag(x.n)}),
        .uint32, .fixed32 => try w.print("{d}", .{@as(u32, @truncate(x.n))}),
        .uint64, .fixed64 => try w.print("{d}", .{x.n}),
        .double => try float(w, @bitCast(x.n)),
        .float => try float(w, @as(f32, @bitCast(@as(u32, @truncate(x.n))))),
        .string, .bytes => try quote(w, x.bytes), // (bytes are a string: the input has none)
        .@"enum" => {
            const n: i32 = @truncate(@as(i64, @bitCast(x.n)));
            for (f.@"enum".?.values) |v| if (v.number == n) return w.print(".{s}", .{v.name});
            try w.print(".UNRECOGNIZED({d})", .{n});
        },
        .message, .group => {
            var all: std.ArrayList(Pair) = .empty;
            try eachField(a, x.message, false, &all);
            try w.writeAll("struct(");
            for (all.items, 0..) |p, i| try w.print("{s}{s} = {s}", .{ if (i > 0) ", " else "", p[0], p[1] });
            try w.writeByte(')');
        },
    }
}

// As Go's 'g' has it: 0.75, 100000.0, 1e+06.
fn float(w: *std.Io.Writer, v: f64) !void {
    if (!std.math.isFinite(v)) return w.writeAll("None"); // (the input has no infinities)
    var buf: [64]u8 = undefined;
    const e = std.fmt.bufPrint(&buf, "{e}", .{v}) catch unreachable;
    const mark = std.mem.indexOfScalar(u8, e, 'e').?;
    const exp = std.fmt.parseInt(i32, e[mark + 1 ..], 10) catch unreachable;
    if (v != 0 and (exp < -4 or exp >= 21 or exp >= 6 and exp >= std.mem.count(u8, e[0..mark], "") - 1 - @intFromBool(std.mem.indexOfScalar(u8, e[0..mark], '.') != null) - @intFromBool(e[0] == '-')))
        return w.print("{s}e{c}{d:0>2}", .{ e[0..mark], @as(u8, if (exp < 0) '-' else '+'), @abs(exp) });
    const d = std.fmt.bufPrint(&buf, "{d}", .{v}) catch unreachable;
    try w.writeAll(d);
    if (std.mem.indexOfScalar(u8, d, '.') == null) try w.writeAll(".0");
}

fn quote(w: *std.Io.Writer, s: []const u8) !void {
    try w.writeByte('"');
    var i: usize = 0;
    while (i < s.len) {
        const b = s[i];
        if (b < 0x80) {
            i += 1;
            switch (b) {
                '"', '\\' => try w.print("\\{c}", .{b}),
                '\n' => try w.writeAll("\\n"),
                '\r' => try w.writeAll("\\r"),
                '\t' => try w.writeAll("\\t"),
                7 => try w.writeAll("\\a"),
                8 => try w.writeAll("\\b"),
                11 => try w.writeAll("\\v"),
                12 => try w.writeAll("\\f"),
                0...6, 14...31, 127 => try w.print("\\x{x:0>2}", .{b}),
                else => try w.writeByte(b),
            }
            continue;
        }
        const n = std.unicode.utf8ByteSequenceLength(b) catch 0;
        const point = if (n > 0 and i + n <= s.len) std.unicode.utf8Decode(s[i..][0..n]) catch null else null;
        if (point) |p| {
            // (what a line can't be read by, or hides)
            if (p < 0xa0 or p == 0xad or p >= 0x2000 and p <= 0x200f or p >= 0x2028 and p <= 0x202f or p == 0xfeff) try w.print("\\u{x:0>4}", .{p}) else try w.writeAll(s[i..][0..n]);
            i += n;
        } else {
            try w.print("\\x{x:0>2}", .{b});
            i += 1;
        }
    }
    try w.writeByte('"');
}

// ---- values to bytes

/// A value of the program as a message of type m: a struct's fields that
/// have the names of the message's; others are left out, and so is None. v is
/// as system/host.ray's json_encode has it, numbers as text: a struct or dict is an
/// object, a case {"": its name, "values": [...]}. error.Failed: why.
pub fn encode(a: Allocator, m: *const Message, v: Value, why: *[]const u8) error{ Failed, OutOfMemory }![]const u8 {
    var e = Encoder{ .a = a, .why = why };
    var out: std.ArrayList(u8) = .empty;
    try e.message(m, v, &out);
    return out.items;
}

const Encoder = struct {
    a: Allocator,
    why: *[]const u8,

    fn failed(e: *Encoder, comptime f: []const u8, args: anytype) error{ Failed, OutOfMemory } {
        e.why.* = try std.fmt.allocPrint(e.a, f, args);
        return error.Failed;
    }

    fn typed(e: *Encoder, v: Value) []const u8 {
        const c = caseOf(v) orelse return typeName(v);
        return std.mem.concat(e.a, u8, &.{ ".", c.name }) catch "a case";
    }

    // It failed within something: say where first.
    fn in(e: *Encoder, x: error{ Failed, OutOfMemory }, comptime f: []const u8, args: anytype) error{ Failed, OutOfMemory } {
        if (x == error.OutOfMemory) return x;
        return e.failed(f ++ ": {s}", args ++ .{e.why.*});
    }

    fn message(e: *Encoder, m: *const Message, v: Value, out: *std.ArrayList(u8)) error{ Failed, OutOfMemory }!void {
        if (v == .string) return e.failed("{s}: not made of literals and structs: {f}", .{ m.name, std.json.fmt(v, .{}) });
        if (v != .object) return e.failed("{s}: want a struct, got {s}", .{ m.name, e.typed(v) });
        const d = v.object;
        // (what has the wrong type is told by the first name, in their order)
        const names = try e.a.dupe([]const u8, d.keys());
        std.mem.sort([]const u8, names, {}, struct {
            fn less(_: void, x: []const u8, y: []const u8) bool {
                return std.mem.lessThan(u8, x, y);
            }
        }.less);
        const parts = try e.a.alloc(std.ArrayList(u8), m.fields.len);
        @memset(parts, .empty);
        next: for (names) |name| {
            const x = d.get(name).?;
            if (x == .null) continue;
            for (m.oneofs, 0..) |o, n| if (eql(u8, o, name)) {
                const nth: u32 = @intCast(n);
                const first = for (m.fields) |*f| {
                    if (Message.oneofOf(f) == nth) break f;
                } else continue;
                const case = caseOf(x);
                const i = if (case) |c| m.find(c.name) else null;
                if (i == null or Message.oneofOf(&m.fields[i.?]) != nth or case.?.held.len != 1)
                    return e.failed("{s}.{s}: want a case of the oneof, .{s}(...), got {s}", .{ m.name, name, first.name, e.typed(x) });
                if (case.?.held[0] == .null) return e.failed("{s}.{s}.{s}: the case holds None", .{ m.name, name, case.?.name });
                e.field(m, &m.fields[i.?], case.?.held[0], &parts[i.?]) catch |why| return e.in(why, "{s}.{s}.{s}", .{ m.name, name, case.?.name });
                continue :next;
            };
            const i = m.find(name) orelse continue;
            if (Message.oneofOf(&m.fields[i])) |o| return e.failed("{s}.{s}: a member of the oneof {s}: give that, as .{s}(...)", .{ m.name, name, m.oneofs[o], name });
            e.field(m, &m.fields[i], x, &parts[i]) catch |why| return e.in(why, "{s}.{s}", .{ m.name, name });
        }
        for (parts) |p| try out.appendSlice(e.a, p.items);
    }

    fn field(e: *Encoder, m: *const Message, f: *const Field, v: Value, out: *std.ArrayList(u8)) error{ Failed, OutOfMemory }!void {
        if (f.repeated and f.message != null and f.message.?.map) return e.map(f, v, out);
        if (!f.repeated) {
            // (proto3 doesn't send what is as if it weren't there)
            const always = !m.proto3 or f.oneof != null;
            return e.value(f, v, always, true, out);
        }
        if (v != .array) return e.failed("want a list, got {s}", .{e.typed(v)});
        const one = switch (f.kind) {
            .string, .bytes, .message, .group => true,
            else => !(f.@"packed" orelse m.proto3),
        };
        var all: std.ArrayList(u8) = .empty;
        for (v.array.items, 0..) |x, i| e.value(f, x, true, one, if (one) out else &all) catch |why| return e.in(why, "[{d}]", .{i});
        if (!one and all.items.len > 0) {
            try e.varint(out, @as(u64, f.number) << 3 | 2);
            try e.varint(out, all.items.len);
            try out.appendSlice(e.a, all.items);
        }
    }

    fn map(e: *Encoder, f: *const Field, v: Value, out: *std.ArrayList(u8)) !void {
        const entry = f.message.?;
        const k = &entry.fields[0];
        switch (v) {
            .object => |d| for (d.keys(), d.values()) |name, x| {
                // (JSON's keys are strings: an int key is its digits)
                const key: Value = switch (k.kind) {
                    .string => .{ .string = name },
                    .bool => .{ .bool = eql(u8, name, "true") or eql(u8, name, "True") },
                    else => .{ .number_string = name },
                };
                try e.pair(f, entry, key, x, out);
            },
            .array => |all| for (all.items) |x| {
                const d = if (x == .object) x.object else return e.failed("want struct(key = ..., value = ...), got {f}", .{std.json.fmt(x, .{})});
                const key = d.get("key");
                const held = d.get("value");
                if (key == null or held == null) return e.failed("want struct(key = ..., value = ...), got {f}", .{std.json.fmt(x, .{})});
                try e.pair(f, entry, key.?, held.?, out);
            },
            else => return e.failed("want a dict or a list of struct(key, value), got {s}", .{e.typed(v)}),
        }
    }

    fn pair(e: *Encoder, f: *const Field, m: *const Message, k: Value, v: Value, out: *std.ArrayList(u8)) !void {
        var both: std.ArrayList(u8) = .empty;
        e.value(&m.fields[0], k, true, true, &both) catch |why| return e.in(why, "key", .{});
        e.value(&m.fields[1], v, true, true, &both) catch |why| return e.in(why, "value", .{});
        try e.varint(out, @as(u64, f.number) << 3 | 2);
        try e.varint(out, both.items.len);
        try out.appendSlice(e.a, both.items);
    }

    fn varint(e: *Encoder, out: *std.ArrayList(u8), n: u64) !void {
        var v = n;
        while (v > 127) : (v >>= 7) try out.append(e.a, @as(u8, @truncate(v)) | 128);
        try out.append(e.a, @truncate(v));
    }

    // always: though it is 0; tag: with its number.
    fn value(e: *Encoder, f: *const Field, v: Value, always: bool, tag: bool, out: *std.ArrayList(u8)) error{ Failed, OutOfMemory }!void {
        var n: u64 = 0;
        var bytes: []const u8 = "";
        switch (f.kind) {
            .bool => n = if (v == .bool) @intFromBool(v.bool) else return e.bad(f, v),
            .int32, .sfixed32, .sint32 => {
                const x = int(i32, v) orelse return e.bad(f, v);
                n = if (f.kind == .sint32) zigzag(x) else if (f.kind == .sfixed32) @as(u32, @bitCast(x)) else @bitCast(@as(i64, x));
            },
            .int64, .sfixed64, .sint64 => {
                const x = int(i64, v) orelse return e.bad(f, v);
                n = if (f.kind == .sint64) zigzag(x) else @bitCast(x);
            },
            .uint32, .fixed32 => n = int(u32, v) orelse return e.bad(f, v),
            .uint64, .fixed64 => n = int(u64, v) orelse return e.bad(f, v),
            .float, .double => {
                const x = std.fmt.parseFloat(f64, if (v == .number_string) v.number_string else return e.bad(f, v)) catch return e.bad(f, v);
                n = if (f.kind == .double) @bitCast(x) else @as(u32, @bitCast(@as(f32, @floatCast(x))));
            },
            .string, .bytes => bytes = if (v == .string) v.string else return e.bad(f, v),
            .@"enum" => n = @bitCast(@as(i64, try e.enumOf(f.@"enum".?, v))),
            .message, .group => {
                var inner: std.ArrayList(u8) = .empty;
                try e.message(f.message.?, v, &inner);
                bytes = inner.items;
            },
        }
        const wire = wireOf(f.kind);
        if (!always and n == 0 and bytes.len == 0 and f.kind != .message and f.kind != .group) return;
        if (tag) try e.varint(out, @as(u64, f.number) << 3 | wire);
        switch (wire) {
            0 => try e.varint(out, n),
            1 => try out.appendSlice(e.a, std.mem.asBytes(&std.mem.nativeToLittle(u64, n))),
            5 => try out.appendSlice(e.a, std.mem.asBytes(&std.mem.nativeToLittle(u32, @truncate(n)))),
            2 => {
                try e.varint(out, bytes.len);
                try out.appendSlice(e.a, bytes);
            },
            else => {
                try out.appendSlice(e.a, bytes);
                try e.varint(out, @as(u64, f.number) << 3 | 4);
            },
        }
    }

    fn enumOf(e: *Encoder, of: *const Enum, v: Value) !i32 {
        const c = caseOf(v) orelse return e.failed("want a case of enum {s}, got {s}", .{ of.name, e.typed(v) });
        if (c.held.len == 0) for (of.values) |x| if (eql(u8, x.name, c.name)) return x.number;
        if (eql(u8, c.name, "UNRECOGNIZED") and c.held.len == 1) if (int(i32, c.held[0])) |n| return n;
        return e.failed("no value .{s} in enum {s}", .{ c.name, of.name });
    }

    fn bad(e: *Encoder, f: *const Field, v: Value) error{ Failed, OutOfMemory } {
        return e.failed("want {s}, got {s}", .{ @tagName(f.kind), e.typed(v) });
    }
};

fn isInt(n: []const u8) bool {
    return std.mem.indexOfAny(u8, n, ".eE") == null;
}

fn int(T: type, v: Value) ?T {
    return if (v == .number_string and isInt(v.number_string)) std.fmt.parseInt(T, v.number_string, 10) catch null else null;
}

const Case = struct { name: []const u8, held: []const Value };

fn caseOf(v: Value) ?Case {
    if (v != .object or v.object.count() != 2) return null;
    const name = v.object.get("") orelse return null;
    const held = v.object.get("values") orelse return null;
    return if (name == .string and held == .array) .{ .name = name.string, .held = held.array.items } else null;
}

fn typeName(v: Value) []const u8 { // (as the program names it)
    return switch (v) {
        .null => "NoneType",
        .bool => "bool",
        .string => "string",
        .number_string => |n| if (isInt(n)) "int" else "float",
        .integer => "int",
        .float => "float",
        .array => "list",
        .object => "dict",
    };
}
