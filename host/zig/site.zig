//! What a native server (`raisin build --serve`) is served from, which its file has in
//! it: the program's source, the one that serve.ray derived from it (which is what was
//! compiled), the templates and other files of its pages, and the services' descriptor
//! set; and serve.ray's own files. A path under the templates' directory that isn't one
//! of them is none, whatever is on this machine's disk.
const std = @import("std");
const files = @import("files.zig");

const Allocator = std.mem.Allocator;
const eql = std.mem.eql;

/// Where serve.ray finds its own files: the second word of what it runs, as it takes it apart.
pub const HOST = "/%raisin/host/zig";
pub const OWN = "/%raisin/";

pub const File = struct { path: []const u8, size: usize, data: []const u8 = "" };

pub const Site = struct {
    program: []const u8,
    templates: []const u8,
    descriptor: []const u8 = "",
    files: []File = &.{},

    pub fn read(s: *const Site, path: []const u8) ?[]const u8 {
        for (s.files) |f| if (eql(u8, f.path, path)) return f.data;
        return null;
    }

    fn under(dir: []const u8, path: []const u8) ?[]const u8 {
        return if (path.len > dir.len and std.mem.startsWith(u8, path, dir) and path[dir.len] == '/') path[dir.len + 1 ..] else null;
    }

    /// Is it a path that only this answers for?
    pub fn owns(s: *const Site, path: []const u8) bool {
        return s.read(path) != null or eql(u8, path, s.templates) or under(s.templates, path) != null;
    }

    /// The names in directory dir, sorted, a line each; null: there is none.
    pub fn list(s: *const Site, a: Allocator, dir: []const u8) !?[]const u8 {
        var names: std.ArrayList([]const u8) = .empty;
        next: for (s.files) |f| {
            const rest = under(dir, f.path) orelse continue;
            const name = rest[0 .. std.mem.indexOfScalar(u8, rest, '/') orelse rest.len];
            for (names.items) |n| if (eql(u8, n, name)) continue :next;
            try names.append(a, name);
        }
        if (names.items.len == 0 and !eql(u8, dir, s.templates)) return null;
        std.mem.sort([]const u8, names.items, {}, struct {
            fn less(_: void, x: []const u8, y: []const u8) bool {
                return std.mem.lessThan(u8, x, y);
            }
        }.less);
        var out: std.ArrayList(u8) = .empty;
        for (names.items) |n| try out.print(a, "{s}\n", .{n});
        return out.items;
    }

    /// Where the files are that the program writes itself, beside the templates (serve.ray's config["data"]).
    pub fn data(s: *const Site, a: Allocator) ![]const u8 {
        return std.fmt.allocPrint(a, "/.{s}", .{try files.resolve(a, s.templates)}); // (a name that the templates haven't)
    }

    /// Adds a file, as it is on this disk now.
    pub fn add(s: *Site, a: Allocator, path: []const u8, from: []const u8) !void {
        if (s.read(path) != null) return;
        const text = try files.read(a, from);
        s.files = try std.mem.concat(a, File, &.{ s.files, &.{.{ .path = path, .size = text.len, .data = text }} });
    }
};
