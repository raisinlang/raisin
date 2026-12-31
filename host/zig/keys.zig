//! The keys that events are split by (--independent-by and --related-by;
//! EXTENSIONS.md, "Groups"), and which groups each of them says.
//!
//! An independent key says where an event has to be: those with one value of it
//! are taken by one group, one after another. There may be several, each for
//! other methods: --independent-by=order_id,account has a method whose request
//! has an order_id go by that, and else by its account. After a key come the
//! methods, forms and components in which it has another name:
//! order_id,Cancel.clordid,account,Book.acct.
//!
//! The related key says what the data is about that independent events share: a
//! request with it and no independent key goes to every group (with
//! --spread, to those that have the data of its value).
//!
//! All of it is kept as one text, in FILE.groups: order_id,account,related=symbol,spread=1,spread=ACME=4.
//! (Until December 2026 `related=` was `affinity=`.)
const std = @import("std");
const proto = @import("proto.zig");
const after = @import("plain.zig").after;

const Allocator = std.mem.Allocator;
const eql = std.mem.eql;
const testing = std.testing;

/// Its name in a method, form or component, by that one's name, where it is another.
const Others = std.StringArrayHashMapUnmanaged([]const u8);
const Key = struct { field: []const u8, other: Others = .empty };

/// How the text is written now.
pub fn textOf(a: Allocator, split: []const u8) ![]const u8 {
    return std.mem.replaceOwned(u8, a, split, ",affinity=", ",related=");
}

/// The text as the options that say it.
pub fn optionsOf(a: Allocator, split: []const u8) ![]const u8 {
    var keys: std.ArrayList(u8) = .empty;
    var spreads: std.ArrayList(u8) = .empty;
    var related: []const u8 = "";
    var parts = std.mem.splitScalar(u8, split, ',');
    while (parts.next()) |p| {
        if (after(p, "related=")) |f| {
            related = f;
            continue;
        }
        const spread = after(p, "spread=");
        const to = if (spread != null) &spreads else &keys;
        if (to.items.len > 0) try to.append(a, ',');
        try to.appendSlice(a, spread orelse p);
    }
    return std.mem.concat(a, u8, &.{ "--independent-by=", keys.items, if (related.len > 0) " --related-by=" else "", related, if (spreads.items.len > 0) " --spread=" else "", spreads.items });
}

/// Where a request goes.
pub const Place = union(enum) {
    /// To the group of its key.
    one: struct { of: usize, field: []const u8 },
    /// It has only the related key: to all groups that have its data.
    related,
    /// It wants a stream, and doesn't say of which: of every group.
    every,
    /// It can't be told.
    none,

    fn text(p: Place, a: Allocator, k: *const Keys) ![]const u8 {
        return switch (p) {
            .one => |x| std.fmt.allocPrint(a, "to the group of its {s}", .{x.field}),
            .related => std.fmt.allocPrint(a, "to the groups of its {s}", .{k.related}),
            .every => "to every group",
            .none => "",
        };
    }
};

/// Which group a request is for. It is never changed, but another may take its place.
pub const Keys = struct {
    split: []const u8, // the text that it was made of
    keys: []Key = &.{},
    related: []const u8 = "", // --related-by's field
    spread: u32 = 0, // --spread: how many groups have the data of one of its values; 0: all
    spreads: std.StringHashMapUnmanaged(u32) = .empty, // ... of these values, instead
    methods: []const proto.Method = &.{},
    unknown: []const []const u8 = &.{}, // the names in keys' others that are no method's: a form's or a component's, or wrong

    /// Reads the text of the keys, for these methods, in memory of a's. error.Failed: why.
    pub fn of(a: Allocator, split: []const u8, methods: []const proto.Method, why: *[]const u8) !*Keys {
        const k = try a.create(Keys);
        k.* = .{ .split = split, .methods = methods };
        var keys: std.ArrayList(Key) = .empty;
        var unknown: std.ArrayList([]const u8) = .empty;
        const bad = struct {
            fn bad(b: Allocator, w: *[]const u8, s: []const u8, comptime f: []const u8, args: anytype) error{ Failed, OutOfMemory } {
                w.* = try std.fmt.allocPrint(b, "{s}: " ++ f, .{try optionsOf(b, s)} ++ args);
                return error.Failed;
            }
        }.bad;
        var parts = std.mem.splitScalar(u8, split, ',');
        while (parts.next()) |part| {
            if (after(part, "related=")) |f| {
                if (f.len == 0 or std.mem.indexOfAny(u8, f, ".=") != null or k.related.len > 0) return bad(a, why, split, "--related-by wants one FIELD", .{});
                k.related = f;
                continue;
            }
            if (after(part, "spread=")) |s| {
                const eq = std.mem.lastIndexOfScalar(u8, s, '=');
                const value = if (eq) |i| s[0..i] else "";
                const n = std.fmt.parseInt(u32, if (eq) |i| s[i + 1 ..] else s, 10) catch 0;
                if (n < 1 or eq == null and k.spread != 0 or eq != null and value.len == 0)
                    return bad(a, why, split, "--spread wants N, then VALUE=N for each value of the --related-by field that is to have another number of groups", .{});
                if (eq != null) try k.spreads.put(a, value, n) else k.spread = n;
                continue;
            }
            const dot = std.mem.indexOfScalar(u8, part, '.');
            const name = part[0 .. dot orelse part.len];
            const field = if (dot) |i| part[i + 1 ..] else "";
            if (name.len == 0 or dot != null and (field.len == 0 or keys.items.len == 0) or std.mem.indexOfScalar(u8, part, '=') != null)
                return bad(a, why, split, "want FIELD, or FIELD,NAME.OTHER,... where a method, form or component NAME calls it OTHER, and then other keys the same way", .{});
            if (dot == null) {
                for (keys.items) |x| if (eql(u8, x.field, name)) return bad(a, why, split, "{s} is there twice", .{name});
                try keys.append(a, .{ .field = name });
                continue;
            }
            k.keys = keys.items;
            if (k.other(name) != null) return bad(a, why, split, "{s} can go by one key only", .{name});
            var known = false;
            for (methods) |*m| if (eql(u8, m.name, name)) {
                known = true;
                if (has(m, field) == null) return bad(a, why, split, "{s}: {s} has no field {s}", .{ part, shortName(m.input.name), field });
            };
            if (!known) try unknown.append(a, name);
            try keys.items[keys.items.len - 1].other.put(a, name, field);
        }
        k.keys = keys.items;
        k.unknown = unknown.items;
        if (keys.items.len == 0) return bad(a, why, split, "want a FIELD", .{});
        for (keys.items) |x| if (eql(u8, x.field, k.related)) return bad(a, why, split, "{s} can't be both", .{k.related});
        if ((k.spread != 0 or k.spreads.count() > 0) and (k.related.len == 0 or k.spread == 0))
            return bad(a, why, split, "--spread needs --related-by, and a number for every value first", .{});
        for (methods) |*m| {
            const p = k.place(m);
            for ([_][]const u8{ if (p == .one) p.one.field else "", k.related }) |name| if (has(m, name)) |f| {
                if (f.repeated or f.message != null) return bad(a, why, split, "{s}.{s} isn't one value", .{ shortName(m.input.name), f.name });
            };
        }
        return k;
    }

    /// The independent keys, to be read: "order_id or account".
    pub fn names(k: *const Keys, a: Allocator) ![]const u8 {
        const out = try a.alloc([]const u8, k.keys.len);
        for (out, k.keys) |*to, x| to.* = x.field;
        return std.mem.join(a, " or ", out);
    }

    /// The field that is the key of the method, form or component name, if one was said (NAME.FIELD).
    pub fn other(k: *const Keys, name: []const u8) ?@FieldType(Place, "one") {
        const short = if (std.mem.endsWith(u8, name, "_request")) name[0 .. name.len - "_request".len] else name;
        for (k.keys, 0..) |x, i| if (x.other.get(name) orelse x.other.get(short)) |f| return .{ .of = i, .field = f };
        return null;
    }

    /// Where m's requests go.
    pub fn place(k: *const Keys, m: *const proto.Method) Place {
        if (k.other(m.name)) |x| return .{ .one = x };
        for (k.keys, 0..) |x, i| if (has(m, x.field) != null) return .{ .one = .{ .of = i, .field = x.field } };
        if (m.streaming) return .every;
        return if (has(m, k.related) != null) .related else .none;
    }

    /// Does an event that goes by key i need the --related-by field too? With --spread, the
    /// first key's do, as they are taken where the data of its value is. Those of another
    /// key go by it alone: an account's have to be in one group, whatever symbols they name.
    pub fn needsRelated(k: *const Keys, i: usize) bool {
        return k.spread != 0 and i == 0;
    }

    /// The group (from 0, of n) of an event with value v of key i, and r of the --related-by field.
    pub fn group(k: *const Keys, i: usize, v: []const u8, r: []const u8, n: u32) u32 {
        if (!k.needsRelated(i)) return hash(v) % n;
        const all = k.withData(r, n);
        return all.at(hash(v) % all.count);
    }

    /// Those that have the data of a value of the related key: with --spread, as many as it says,
    /// from the one that the value hashes to; else every one.
    pub fn withData(k: *const Keys, r: []const u8, n: u32) Some {
        if (k.spread == 0) return .{ .n = n, .count = n };
        return .{ .n = n, .first = hash(r) % n, .count = @min(k.spreads.get(r) orelse k.spread, n) };
    }

    pub const Some = struct {
        n: u32,
        first: u32 = 0,
        count: u32,
        pub fn at(s: Some, i: u32) u32 {
            return (s.first + i) % s.n;
        }
    };

    /// The keys as serve/serve.ray's start takes them (config["split"], or its "was").
    const Conf = struct { independent: []const []const u8, other: []const []const u8, related: []const u8, spread: bool, unknown: []const []const u8, broadcast: []const []const u8 = &.{}, was: ?*const Conf = null };

    pub fn conf(k: *const Keys, a: Allocator, was: ?*const Keys) !*const Conf {
        const x = try a.create(Conf);
        const fields = try a.alloc([]const u8, k.keys.len);
        const others = try a.alloc([]const u8, k.keys.len);
        for (k.keys, fields, others) |key, *f, *o| {
            f.* = key.field;
            var text: std.ArrayList(u8) = .empty;
            for (key.other.keys(), key.other.values()) |n, v| try text.print(a, "{s}{s}.{s}", .{ if (text.items.len > 0) "," else "", n, v });
            o.* = text.items;
        }
        var every: std.ArrayList([]const u8) = .empty;
        for (k.methods) |*m| if (k.place(m) == .related) try every.append(a, try std.fmt.allocPrint(a, "{s}_request", .{m.name}));
        x.* = .{ .independent = fields, .other = others, .related = k.related, .spread = k.spread != 0, .unknown = k.unknown, .broadcast = every.items, .was = if (was) |w| try w.conf(a, null) else null };
        return x;
    }

    // ---- a key that is added

    /// Why k can't take the place of was, whose events are split already; null: it can. Keys can
    /// be added after those that there are, and a related key where there was none, as nothing
    /// that was taken goes elsewhere then.
    pub fn cant(k: *const Keys, a: Allocator, was: *const Keys) !?[]const u8 {
        const why: []const u8 = blk: {
            const ends = "keys can only be added, after those that there are";
            if (k.keys.len < was.keys.len) break :blk ends;
            for (was.keys, k.keys[0..was.keys.len]) |x, y| if (!eql(u8, x.field, y.field)) break :blk ends;
            if (was.related.len > 0 and !eql(u8, was.related, k.related)) break :blk "the related key can't be changed";
            var same = k.spread == was.spread and k.spreads.count() == was.spreads.count();
            var it = was.spreads.iterator();
            while (it.next()) |e| same = same and k.spreads.get(e.key_ptr.*) == e.value_ptr.*;
            if (!same) break :blk "--spread can't be changed (yet)";
            for (was.unknown) |n| {
                const x = was.other(n).?;
                const y = k.other(n);
                if (y == null or !eql(u8, x.field, y.?.field)) break :blk try std.fmt.allocPrint(a, "{s} goes by its {s}", .{ n, x.field });
            }
            if (try k.moves(a, was)) |x| break :blk x;
            return null;
        };
        return try std.fmt.allocPrint(a, "the events are split with {s}, which can't become {s}: {s}", .{ try optionsOf(a, was.split), try optionsOf(a, k.split), why });
    }

    /// Which of the methods that both have would have events elsewhere than before, if one would. (One that was refused has none.)
    pub fn moves(k: *const Keys, a: Allocator, was: *const Keys) !?[]const u8 {
        for (k.methods) |*m| {
            const old = for (was.methods) |*x| {
                if (eql(u8, x.path, m.path)) break x;
            } else continue;
            const from = try was.taken(old).text(a, was);
            const to = try k.taken(m).text(a, k);
            if (from.len == 0 or eql(u8, from, to)) continue;
            return try std.fmt.allocPrint(a, "{s} goes {s}, and that can't be changed, as there may be events of it already (now it would {s}{s})", .{ m.name, from, if (to.len > 0) "go " else "be refused", to });
        }
        return null;
    }

    // Where m's requests go, or none if they are refused.
    fn taken(k: *const Keys, m: *const proto.Method) Place {
        const p = k.place(m);
        return if (p == .one and k.needsRelated(p.one.of) and has(m, k.related) == null) .none else p;
    }
};

pub fn has(m: *const proto.Method, name: []const u8) ?*const proto.Field {
    if (name.len == 0) return null;
    for (m.input.fields) |*f| if (eql(u8, f.name, name)) return f;
    return null;
}

fn shortName(name: []const u8) []const u8 {
    return name[(if (std.mem.lastIndexOfScalar(u8, name, '.')) |i| i + 1 else 0)..];
}

/// FNV-1a, of 32 bits.
fn hash(key: []const u8) u32 {
    return std.hash.Fnv1a_32.hash(key);
}

/// A bit of v's hash, another for each group n. (That there was one is no reason for the next to be the same.)
pub fn hashBit(v: []const u8, n: u32) bool {
    var h = hash(v);
    h ^= n *% 0x1e3779b1;
    h ^= h >> 15;
    h *%= 0x2c1b3c6d;
    h ^= h >> 12;
    h *%= 0x297a2d39;
    return h >> 15 & 1 == 1;
}

test "keys" {
    var arena: std.heap.ArenaAllocator = .init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var why: []const u8 = "";
    var f = [_]proto.Field{ .{ .name = "order_id" }, .{ .name = "symbol" }, .{ .name = "account" } };
    var place = proto.Message{ .name = "x.Place", .fields = &f };
    var price = proto.Message{ .name = "x.Tick", .fields = f[1..2] };
    var book = proto.Message{ .name = "x.Which", .fields = f[2..3] };
    const methods = [_]proto.Method{
        .{ .name = "Place", .path = "/x/Place", .service = "x", .input = &place, .output = &place, .streaming = false, .client_streaming = false },
        .{ .name = "Price", .path = "/x/Price", .service = "x", .input = &price, .output = &place, .streaming = false, .client_streaming = false },
        .{ .name = "Book", .path = "/x/Book", .service = "x", .input = &book, .output = &place, .streaming = false, .client_streaming = false },
        .{ .name = "All", .path = "/x/All", .service = "x", .input = &price, .output = &place, .streaming = true, .client_streaming = false },
    };
    const one = try Keys.of(a, "order_id", &methods, &why);
    const two = try Keys.of(a, "order_id,account,notes_of.acct,related=symbol", &methods, &why);
    try testing.expectEqualStrings("order_id", one.place(&methods[0]).one.field);
    try testing.expect(one.place(&methods[1]) == .none);
    try testing.expect(two.place(&methods[1]) == .related);
    try testing.expect(two.place(&methods[3]) == .every);
    try testing.expectEqual(1, two.place(&methods[2]).one.of);
    try testing.expectEqualStrings("acct", two.other("notes_of").?.field);
    try testing.expectEqual(null, try two.cant(a, one));
    try testing.expect(std.mem.indexOf(u8, (try one.cant(a, two)).?, "--independent-by=order_id,account,notes_of.acct --related-by=symbol, which can't become --independent-by=order_id: keys can only be added") != null);
    const by_price = try Keys.of(a, "order_id,account,notes_of.acct,Price.symbol,related=symbol2", &methods, &why);
    try testing.expect(std.mem.endsWith(u8, (try by_price.cant(a, two)).?, "the related key can't be changed"));
    try testing.expectError(error.Failed, Keys.of(a, "order_id,Price.nothing", &methods, &why));
    try testing.expectEqualStrings("--independent-by=order_id,Price.nothing: Price.nothing: Tick has no field nothing", why);
    try testing.expectError(error.Failed, Keys.of(a, "order_id,related=symbol,spread=ACME=2", &methods, &why));
    const spread = try Keys.of(a, "order_id,related=symbol,spread=1,spread=ACME=2", &methods, &why);
    try testing.expectEqual(2, spread.withData("ACME", 3).count);
    try testing.expectEqual(1, spread.withData("BOLT", 3).count);
    const some = spread.withData("ACME", 3);
    const g = spread.group(0, "A1", "ACME", 3);
    try testing.expect(g == some.at(0) or g == some.at(1));
    try testing.expectEqual(0x811c9dc5, hash(""));
    try testing.expectEqualStrings("--independent-by=order_id --related-by=symbol --spread=1,ACME=2", try optionsOf(a, spread.split));
}
