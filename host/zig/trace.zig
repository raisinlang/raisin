//! Tracebacks, as starlark-go prints them, from where each function on the
//! stack is in the module (innermost first).
const std = @import("std");

pub const Frame = struct { file: []const u8, line: usize, col: usize, name: []const u8, builtin: ?[]const u8 };

/// Starlark frames, outermost first. builtin: the builtin the frame was
/// calling when the error happened, if any: named by the call's marker (a
/// direct call), or else by the outermost hidden frame called from it (a
/// builtin called as a value). A hidden frame named "%dyn" (rt_obj_calldyn: a
/// library object being called) takes its name from callnames, innermost first.
/// d is the engine's: what is at each of stack (wasm.Debug: offsets in the module).
pub fn frames(a: std.mem.Allocator, d: anytype, stack: []const u32, plain: bool, callnames: []const []const u8) ![]Frame {
    var out: std.ArrayList(Frame) = .empty;
    var dyn: usize = 0;
    var hidden: ?[]const u8 = null; // outermost hidden frame since the last Starlark frame
    var callee: ?usize = null; // the frame before
    for (stack) |at| {
        const index = d.indexAt(at);
        const inner = callee;
        if (@hasDecl(std.meta.Child(@TypeOf(d)), "misplaced")) if (inner) |c| if (d.func(index).kind != .star and d.misplaced(index, at, c)) continue;
        callee = index;
        const f = d.func(index);
        if (f.kind == .none) continue;
        if (f.kind == .hidden) { // prelude code and wrappers act like builtins
            // (private prelude functions, "_..." , only called by generated code
            // such as compiler/ext/reactive.ray's, are not named as builtins)
            var name = f.name;
            if (std.mem.eql(u8, name, "%dyn")) {
                name = if (dyn < callnames.len) callnames[dyn] else "?";
                dyn += 1;
            }
            if (!std.mem.startsWith(u8, name, "_")) hidden = name;
            continue;
        }
        // (dyn: argument binding failed before the body started: report the
        // callee's frame at its entry; otherwise its body frame is shown)
        if (f.kind == .dyn and out.items.len > 0) continue;
        const tag = if (f.kind == .dyn) f.entry else d.tagAt(index, at, inner) orelse continue;
        const p = d.pos[tag];
        // attribute errors of a method call point at its "."
        const dot = plain and out.items.len == 0 and p.dot_line > 0;
        const direct = if (p.builtin) |b| if (std.mem.startsWith(u8, d.builtins[b], "_")) null else d.builtins[b] else null;
        try out.append(a, .{
            .file = d.files[p.file],
            .line = if (dot) p.dot_line else p.line,
            .col = if (dot) p.dot_col else p.col,
            .name = f.name,
            .builtin = direct orelse hidden,
        });
        hidden = null;
    }
    std.mem.reverse(Frame, out.items);
    return out.items;
}

pub fn format(a: std.mem.Allocator, all: []const Frame, message: []const u8, plain: bool) ![]const u8 {
    var out: std.Io.Writer.Allocating = .init(a);
    const w = &out.writer;
    if (all.len > 0) try w.writeAll("Traceback (most recent call last):\n");
    for (all, 1..) |f, i| {
        try w.print("  {s}:{d}:{d}: in {s}\n", .{ f.file, f.line, f.col, f.name });
        // a builtin that called back into Starlark (sorted(key=f), min(key=f),
        // ...) shows as its own frame, as in starlark-go
        if (f.builtin) |b| if (i < all.len) try w.print("  <builtin>: in {s}\n", .{b});
    }
    const inner = if (all.len > 0 and !plain) all[all.len - 1].builtin else null;
    if (inner) |b| try w.print("Error in {s}: {s}\n", .{ b, message }) else try w.print("Error: {s}\n", .{message});
    return out.written();
}
