//! What serve/serve.ray needs for users (EXTENSIONS.md, "Users"): password
//! hashes, and signed session cookies. As host/serve/auth.go, whose hashes
//! and cookies these are.
const std = @import("std");
const files = @import("files.zig");
const c = std.c;

const Allocator = std.mem.Allocator;
const Mac = std.crypto.auth.hmac.sha2.HmacSha256;
const b64 = std.base64.url_safe_no_pad;

const ITERATIONS = 200000;

fn encode(a: Allocator, data: []const u8) ![]const u8 {
    return b64.Encoder.encode(try a.alloc(u8, b64.Encoder.calcSize(data.len)), data);
}

fn decode(a: Allocator, text: []const u8) ![]const u8 {
    const out = try a.alloc(u8, try b64.Decoder.calcSizeForSlice(text));
    try b64.Decoder.decode(out, text);
    return out;
}

/// "pbkdf2_sha256$<iterations>$<salt>$<hash>", with a random salt.
pub fn hash(a: Allocator, password: []const u8) ![]const u8 {
    var salt: [16]u8 = undefined;
    try files.io.randomSecure(&salt);
    var key: [32]u8 = undefined;
    try std.crypto.pwhash.pbkdf2(&key, password, &salt, ITERATIONS, Mac);
    return std.fmt.allocPrint(a, "pbkdf2_sha256${d}${s}${s}", .{ ITERATIONS, try encode(a, &salt), try encode(a, &key) });
}

/// Does password have that hash?
pub fn check(a: Allocator, password: []const u8, encoded: []const u8) bool {
    var parts = std.mem.splitScalar(u8, encoded, '$');
    if (!std.mem.eql(u8, parts.first(), "pbkdf2_sha256")) return false;
    const n = std.fmt.parseInt(u32, parts.next() orelse return false, 10) catch return false;
    const salt = decode(a, parts.next() orelse return false) catch return false;
    const want = decode(a, parts.next() orelse return false) catch return false;
    if (parts.next() != null or n < 1 or n > 10000000 or want.len != 32) return false;
    var key: [32]u8 = undefined;
    std.crypto.pwhash.pbkdf2(&key, password, salt, n, Mac) catch return false;
    return std.crypto.timing_safe.eql([32]u8, key, want[0..32].*);
}

/// Signs text with a secret key.
pub const Signer = struct {
    key: []const u8,

    /// The key in the file at path, made if there is none; path "": one for
    /// this run only. error.Failed: why.
    pub fn init(a: Allocator, path: []const u8, why: *[]const u8) !Signer {
        if (path.len > 0) if (files.read(a, path)) |text| {
            const digits = std.mem.trim(u8, text, " \t\r\n");
            const key = try a.alloc(u8, digits.len / 2);
            const k = std.fmt.hexToBytes(key, digits) catch "";
            if (k.len >= 16) return .{ .key = k };
            why.* = try std.fmt.allocPrint(a, "{s}: not a secret key (hex)", .{path});
            return error.Failed;
        } else |e| if (e != error.FileNotFound) {
            why.* = try std.fmt.allocPrint(a, "{s}: {s}", .{ path, files.why(e) });
            return error.Failed;
        };
        const key = try a.alloc(u8, 32);
        try files.io.randomSecure(key);
        if (path.len > 0) {
            // (readable by this user only from the start)
            const fd = c.open(try a.dupeSentinel(u8, path, 0), .{ .ACCMODE = .WRONLY, .CREAT = true, .EXCL = true, .CLOEXEC = true }, @as(c.mode_t, 0o600));
            const text = try std.fmt.allocPrint(a, "{x}\n", .{key});
            const wrote = fd >= 0 and c.write(fd, text.ptr, text.len) == text.len;
            if (fd >= 0) _ = c.close(fd);
            if (!wrote) {
                why.* = try std.fmt.allocPrint(a, "{s}: it can't be written", .{path});
                return error.Failed;
            }
        }
        return .{ .key = key };
    }

    fn mac(s: *const Signer, a: Allocator, text: []const u8) ![]const u8 {
        var out: [Mac.mac_length]u8 = undefined;
        Mac.create(&out, text, s.key);
        return encode(a, &out);
    }

    /// text and its signature, for a cookie.
    pub fn sign(s: *const Signer, a: Allocator, text: []const u8) ![]const u8 {
        return std.mem.concat(a, u8, &.{ try encode(a, text), ".", try s.mac(a, text) });
    }

    /// The text that sign made token of; null: it didn't.
    pub fn unsign(s: *const Signer, a: Allocator, token: []const u8) !?[]const u8 {
        const dot = std.mem.indexOfScalar(u8, token, '.') orelse return null;
        const text = decode(a, token[0..dot]) catch return null;
        const got = token[dot + 1 ..];
        const want = try s.mac(a, text);
        if (got.len != want.len) return null;
        var differs: u8 = 0;
        for (got, want) |x, y| differs |= x ^ y;
        return if (differs == 0) text else null;
    }
};
