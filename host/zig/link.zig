//! How the servers of a cluster talk (design/clusters.md): encrypted, and only with one that has
//! the same secret. It is Noise_NNpsk0_25519_ChaChaPoly_BLAKE2s (noiseprotocol.org/noise.html,
//! revision 34): both prove that they know the secret, and each connection has keys of its own,
//! which nobody finds out later either, even with the secret.
//!
//! Each message is its length, two bytes (the high one first), and that many bytes. The first two
//! are the handshake's; those that follow are what is said, each at most 65,519 bytes of it.
//! What the first of the handshake says could be sent again by somebody else, so it says nothing.
const std = @import("std");
const files = @import("files.zig");
const c = std.c;

const Blake = std.crypto.hash.blake2.Blake2s256;
const Hmac = std.crypto.auth.hmac.Hmac(Blake);
const Curve = std.crypto.dh.X25519;
const Seal = std.crypto.aead.chacha_poly.ChaCha20Poly1305;

const NAME = "Noise_NNpsk0_25519_ChaChaPoly_BLAKE2s";
/// Another version of what the servers say would have another.
const PROLOGUE = "raisin: the servers of a cluster, 1";
const TAG = Seal.tag_length;
const MOST = 65535;
pub const Key = [32]u8;

pub const Error = error{ OtherSecret, Closed, OutOfMemory };

const Cipher = struct {
    key: Key,
    n: u64 = 0,

    fn nonce(x: *Cipher) [12]u8 {
        var out = @as([12]u8, @splat(0));
        std.mem.writeInt(u64, out[4..12], x.n, .little);
        x.n += 1;
        return out;
    }

    // to: as long as text, and TAG more
    fn seal(x: *Cipher, to: []u8, about: []const u8, text: []const u8) void {
        Seal.encrypt(to[0..text.len], to[text.len..][0..TAG], text, about, x.nonce(), x.key);
    }

    fn open(x: *Cipher, to: []u8, about: []const u8, sealed: []const u8) Error!void {
        if (sealed.len < TAG) return error.OtherSecret;
        const n = sealed.len - TAG;
        Seal.decrypt(to[0..n], sealed[0..n], sealed[n..][0..TAG].*, about, x.nonce(), x.key) catch return error.OtherSecret;
    }
};

/// The two messages, from which both sides have their keys.
const Handshake = struct {
    h: Key,
    chain: Key,
    cipher: Cipher,
    own: Curve.KeyPair,
    secret: Key,

    fn init(secret: Key, prologue: []const u8, own: Curve.KeyPair) Handshake {
        comptime std.debug.assert(NAME.len > 32);
        var h: Key = undefined;
        Blake.hash(NAME, &h, .{});
        var x = Handshake{ .h = h, .chain = h, .cipher = .{ .key = undefined }, .own = own, .secret = secret };
        x.mix(prologue);
        return x;
    }

    fn mix(x: *Handshake, data: []const u8) void {
        var b = Blake.init(.{});
        b.update(&x.h);
        b.update(data);
        b.final(&x.h);
    }

    // The next keys from the chain and what both have (the specification's HKDF)
    fn keys(x: *const Handshake, comptime n: usize, from: []const u8) [n]Key {
        var temp: Key = undefined;
        Hmac.create(&temp, from, &x.chain);
        var out: [n]Key = undefined;
        for (&out, 1..) |*k, i| {
            var m = Hmac.init(&temp);
            if (i > 1) m.update(&out[i - 2]);
            m.update(&.{@intCast(i)});
            m.final(k);
        }
        return out;
    }

    fn mixKey(x: *Handshake, from: []const u8) void {
        const k = x.keys(2, from);
        x.chain = k[0];
        x.cipher = .{ .key = k[1] };
    }

    // "psk"
    fn mixSecret(x: *Handshake) void {
        const k = x.keys(3, &x.secret);
        x.chain = k[0];
        x.mix(&k[1]);
        x.cipher = .{ .key = k[2] };
    }

    // "e", which with a psk is a part of the key too
    fn mixPublic(x: *Handshake, public: Key) void {
        x.mix(&public);
        x.mixKey(&public);
    }

    // "ee"
    fn mixShared(x: *Handshake, other: Key) Error!void {
        x.mixKey(&(Curve.scalarmult(x.own.secret_key, other) catch return error.OtherSecret));
    }

    // Writes a message: this side's public key, and text sealed. Its length.
    fn say(x: *Handshake, to: []u8, text: []const u8, first: bool, other: Key) Error!usize {
        if (first) x.mixSecret();
        to[0..32].* = x.own.public_key;
        x.mixPublic(x.own.public_key);
        if (!first) try x.mixShared(other);
        const sealed = to[32..][0 .. text.len + TAG];
        x.cipher.seal(sealed, &x.h, text);
        x.mix(sealed);
        return 32 + sealed.len;
    }

    // Reads one: the other's public key. to: what it said goes there.
    fn hear(x: *Handshake, to: []u8, said: []const u8, first: bool) Error!Key {
        if (said.len < 32 + TAG) return error.OtherSecret;
        const other = said[0..32].*;
        if (first) x.mixSecret();
        x.mixPublic(other);
        if (!first) try x.mixShared(other);
        try x.cipher.open(to, &x.h, said[32..]);
        x.mix(said[32..]);
        return other;
    }

    // The keys of what is said after it: of the one that began, and of the other
    fn split(x: *const Handshake) [2]Cipher {
        const k = x.keys(2, "");
        return .{ .{ .key = k[0] }, .{ .key = k[1] } };
    }
};

/// A connection. One thread may read while another writes; each by itself.
pub const Link = struct {
    fd: c.fd_t,
    in: Cipher,
    out: Cipher,
    // what was read and not yet asked for
    buf: [MOST]u8 = undefined,
    at: usize = 0,
    end: usize = 0,
    sealed: [2 + MOST]u8 = undefined,

    /// Of a connected socket: the handshake, by the one that connected (begins) or the other.
    /// Its time limit is that of the socket.
    pub fn init(l: *Link, fd: c.fd_t, secret: Key, begins: bool) Error!void {
        l.* = .{ .fd = fd, .in = undefined, .out = undefined };
        var x = Handshake.init(secret, PROLOGUE, .generate(files.io));
        var to: [2 + 32 + TAG]u8 = undefined;
        var said: [32 + TAG]u8 = undefined;
        std.mem.writeInt(u16, to[0..2], 32 + TAG, .big);
        var other: Key = undefined;
        if (begins) {
            _ = try x.say(to[2..], "", true, undefined);
            try writeAll(fd, &to);
        }
        var n: [2]u8 = undefined;
        try readAll(fd, &n);
        if (std.mem.readInt(u16, &n, .big) != said.len) return error.OtherSecret;
        try readAll(fd, &said);
        other = x.hear(&.{}, &said, !begins) catch |e| {
            // (it is told so by an answer that it can't read either)
            if (!begins) {
                files.io.random(to[2..]);
                std.mem.writeInt(u16, to[0..2], 32 + TAG, .big);
                writeAll(fd, &to) catch {};
            }
            return e;
        };
        if (!begins) {
            _ = try x.say(to[2..], "", false, other);
            try writeAll(fd, &to);
        }
        const keys = x.split();
        l.out = keys[@intFromBool(!begins)];
        l.in = keys[@intFromBool(begins)];
    }

    pub fn write(l: *Link, text: []const u8) Error!void {
        var rest = text;
        while (rest.len > 0) {
            const n: usize = @min(rest.len, MOST - TAG);
            std.mem.writeInt(u16, l.sealed[0..2], @intCast(n + TAG), .big);
            l.out.seal(l.sealed[2..][0 .. n + TAG], "", rest[0..n]);
            try writeAll(l.fd, l.sealed[0 .. 2 + n + TAG]);
            rest = rest[n..];
        }
    }

    /// At least one byte, and no more than there are now.
    pub fn read(l: *Link, to: []u8) Error!usize {
        while (l.at == l.end) {
            var n: [2]u8 = undefined;
            try readAll(l.fd, &n);
            const len = std.mem.readInt(u16, &n, .big);
            if (len < TAG) return error.OtherSecret;
            var sealed: [MOST]u8 = undefined;
            try readAll(l.fd, sealed[0..len]);
            try l.in.open(&l.buf, "", sealed[0..len]);
            l.at = 0;
            l.end = len - TAG;
        }
        const n = @min(to.len, l.end - l.at);
        @memcpy(to[0..n], l.buf[l.at..][0..n]);
        l.at += n;
        return n;
    }

    pub fn readExactly(l: *Link, to: []u8) Error!void {
        var at: usize = 0;
        while (at < to.len) at += try l.read(to[at..]);
    }
};

fn writeAll(fd: c.fd_t, bytes: []const u8) Error!void {
    var rest = bytes;
    while (rest.len > 0) {
        const n = c.send(fd, rest.ptr, rest.len, c.MSG.NOSIGNAL);
        if (n > 0) {
            rest = rest[@intCast(n)..];
        } else if (n == 0 or c.errno(n) != .INTR) return error.Closed;
    }
}

fn readAll(fd: c.fd_t, to: []u8) Error!void {
    var at: usize = 0;
    while (at < to.len) {
        const n = c.read(fd, to.ptr + at, to.len - at);
        if (n > 0) {
            at += @intCast(n);
        } else if (n == 0 or c.errno(n) != .INTR) return error.Closed;
    }
}

const testing = std.testing;

fn unhex(comptime text: []const u8) [text.len / 2]u8 {
    var out: [text.len / 2]u8 = undefined;
    _ = std.fmt.hexToBytes(&out, text) catch unreachable;
    return out;
}

// From cacophony's test vectors, which other implementations of Noise use too.
test "the handshake is Noise's" {
    const prologue = "John Galt";
    const secret = unhex("54686973206973206d7920417573747269616e20706572737065637469766521");
    var a = Handshake.init(secret, prologue, pair(unhex("893e28b9dc6ca8d611ab664754b8ceb7bac5117349a4439a6b0569da977c464a")));
    var b = Handshake.init(secret, prologue, pair(unhex("bbdb4cdbd309f1a1f2e1456967fe288cadd6f712d65dc7b7793d5e63da6b375b")));
    var said: [128]u8 = undefined;
    var text: [64]u8 = undefined;

    var n = try a.say(&said, "Ludwig von Mises", true, undefined);
    try testing.expectEqualSlices(u8, &unhex("ca35def5ae56cec33dc2036731ab14896bc4c75dbb07a61f879f8e3afa4c7944fda936bec35a8adfdff198386f7d5475880897edaaf7495314c99095a2e4d66a"), said[0..n]);
    const of_a = try b.hear(&text, said[0..n], true);
    try testing.expectEqualStrings("Ludwig von Mises", text[0..16]);

    n = try b.say(&said, "Murray Rothbard", false, of_a);
    try testing.expectEqualSlices(u8, &unhex("95ebc60d2b1fa672c1f46a8aa265ef51bfe38e7ccb39ec5be34069f1448088434cd2a371993ba41ea11448024fca32766b169183c9e691a7a433279da7e729"), said[0..n]);
    _ = try a.hear(&text, said[0..n], false);
    try testing.expectEqualStrings("Murray Rothbard", text[0..15]);
    try testing.expectEqualSlices(u8, &unhex("b3e9c846d264120a4211e18307da91157a21e92e69b639c50f027f101db3e1a6"), &a.h);
    try testing.expectEqualSlices(u8, &a.h, &b.h);

    var keys = a.split();
    keys[0].seal(said[0..27], "", "F. A. Hayek");
    try testing.expectEqualSlices(u8, &unhex("bc44da303ae0beb08075fc4eb4e58235c67c2d1f53a4f2fff0bca7"), said[0..27]);
    keys[1].seal(said[0..27], "", "Carl Menger");
    try testing.expectEqualSlices(u8, &unhex("416d1af83e9fa6966ce4e871156b131aa9bd7e9a1d6f8794f4872a"), said[0..27]);
}

fn pair(secret: Key) Curve.KeyPair {
    return .{ .secret_key = secret, .public_key = Curve.recoverPublicKey(secret) };
}

const Side = struct {
    fd: c.fd_t,
    secret: Key,
    result: Error!void = {},
    link: Link = undefined,

    fn run(s: *Side) void {
        s.result = s.link.init(s.fd, s.secret, false);
        if (s.result) |_| {} else |_| _ = c.close(s.fd);
    }
};

fn both(own: Key, other: Key, a: *Link, b: *Side) !Error!void {
    files.io = testing.io;
    var fds: [2]c.fd_t = undefined;
    if (c.socketpair(c.AF.UNIX, c.SOCK.STREAM, 0, &fds) != 0) return error.NoSockets;
    b.* = .{ .fd = fds[1], .secret = other };
    const t = try std.Thread.spawn(.{}, Side.run, .{b});
    const got = a.init(fds[0], own, true);
    t.join();
    return got;
}

test "two servers talk" {
    const a = try testing.allocator.create(Link);
    defer testing.allocator.destroy(a);
    const b = try testing.allocator.create(Side);
    defer testing.allocator.destroy(b);
    const key = @as(Key, @splat(7));
    try try both(key, key, a, b);
    try b.result;

    // (more than one message can take, in both directions)
    const long = try testing.allocator.alloc(u8, 200_000);
    defer testing.allocator.free(long);
    for (long, 0..) |*x, i| x.* = @truncate(i * 31);
    const got = try testing.allocator.alloc(u8, long.len);
    defer testing.allocator.free(got);
    const t = try std.Thread.spawn(.{}, struct {
        fn run(l: *Link, text: []const u8) void {
            l.write(text) catch {};
        }
    }.run, .{ a, long });
    try b.link.readExactly(got);
    t.join();
    try testing.expectEqualSlices(u8, long, got);
    try b.link.write("yes");
    try a.readExactly(got[0..3]);
    try testing.expectEqualStrings("yes", got[0..3]);

    // What is sent back, or changed on the way, isn't taken
    try a.write("order 1");
    var sealed: [2 + 7 + TAG]u8 = undefined;
    try readAll(b.fd, &sealed);
    try writeAll(b.fd, &sealed);
    try testing.expectError(error.OtherSecret, a.read(got));
    sealed[5] ^= 1;
    var again: [MOST]u8 = undefined;
    try testing.expectError(error.OtherSecret, b.link.in.open(&again, "", sealed[2..]));
    _ = c.close(a.fd);
    try testing.expectError(error.Closed, b.link.read(got));
    _ = c.close(b.fd);
}

test "another secret" {
    const a = try testing.allocator.create(Link);
    defer testing.allocator.destroy(a);
    const b = try testing.allocator.create(Side);
    defer testing.allocator.destroy(b);
    const got = try both(@splat(7), @splat(8), a, b);
    try testing.expectError(error.OtherSecret, b.result);
    try testing.expectError(error.OtherSecret, got); // (each side says so)
    _ = c.close(a.fd);
}
