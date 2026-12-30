//! Builds bin/raisin again within a tenth of a second after each change: `host/zig/build.sh --watch`, which says
//! where the libraries are. Zig's compiler stays, and patches the program that it made. Only Zig's own code generator and
//! linker can do that, so the program isn't optimized (V8 is).
//! (Not named build.zig: beside one, every other build here would keep its cache in this directory.)

const std = @import("std");

pub fn build(b: *std.Build) void {
    const m = b.createModule(.{ .root_source_file = b.path("main.zig"), .target = b.graph.host, .optimize = .Debug, .link_libc = true });
    // (first, since V8's part of that section is to follow)
    const start = b.createModule(.{ .target = b.graph.host, .optimize = .Debug });
    start.addAssemblyFile(b.path("section.s"));
    m.addObjectFile(b.addObject(.{ .name = "section", .root_module = start }).getEmittedBin());
    for ([_][]const u8{ "v8", "nghttp2" }) |lib| m.addObjectFile(.{ .cwd_relative = b.option([]const u8, lib, "where that library is").? });
    m.linkSystemLibrary("unwind", .{});
    b.installArtifact(b.addExecutable(.{ .name = "raisin", .root_module = m, .use_llvm = false, .use_lld = false }));
}
