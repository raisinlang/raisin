//! Raisin's own programs, run for others: the compiler (compiler/main.ray) and
//! the type checker (typecheck/main.ray), each compiled itself when needed.
//! What they give is kept beside the program, in __wasmcache__/, as Python
//! keeps bytecode, with what it was made from (path, time and size of each
//! file read), and made again when any of that changed. tools/wasmcache.mjs
//! uses the same files, and says more.
const std = @import("std");
const files = @import("files.zig");
const host = @import("host.zig");
const wasm = @import("wasm.zig");
const engine = @import("engine_v8.zig");

const Allocator = std.mem.Allocator;
const VERSION = 1; // of the header's format
const SECTION = "raisin.cache";
const CACHE_DIR = "__wasmcache__";
const NAMES = "<names>"; // (as wasmcache.mjs's)

/// The options of raisin's own programs: recursive, and plain Starlark
/// (any Starlark interpreter runs them too, and they compare with None).
const TOOL_FLAGS = [_][]const u8{ "--recursion", "--starlarkcompat" };

pub const Flags = []const []const u8;

/// A file as it was when it was read: null if it wasn't there.
const Stamp = struct {
    path: []const u8,
    ms: ?f64 = null,
    size: ?u64 = null,

    fn of(path: []const u8) Stamp {
        const st = files.stat(path) orelse return .{ .path = path };
        const ns = st.mtime.nanoseconds;
        const sec: f64 = @floatFromInt(@divFloor(ns, 1_000_000_000));
        const rest: f64 = @floatFromInt(@mod(ns, 1_000_000_000));
        return .{ .path = path, .ms = sec * 1000 + rest / 1_000_000, .size = st.size };
    }

    fn same(s: Stamp, v: std.json.Value) bool {
        if (v != .array or v.array.items.len != 3) return false;
        const x = v.array.items;
        if (x[0] != .string or !std.mem.eql(u8, x[0].string, s.path)) return false;
        const ms: ?f64 = switch (x[1]) {
            .float => |f| f,
            .integer => |i| @floatFromInt(i),
            else => null,
        };
        const size: ?u64 = if (x[2] == .integer) @intCast(x[2].integer) else null;
        return std.meta.eql(ms, s.ms) and std.meta.eql(size, s.size);
    }

    pub fn jsonStringify(s: Stamp, w: *std.json.Stringify) !void {
        try w.beginArray();
        try w.write(s.path);
        try w.write(s.ms);
        try w.write(s.size);
        try w.endArray();
    }
};

fn fresh(deps: std.json.Value) bool {
    if (deps != .array) return false;
    for (deps.array.items) |d| {
        if (d != .array or d.array.items.len == 0 or d.array.items[0] != .string) return false;
        if (!Stamp.of(d.array.items[0].string).same(d)) return false;
    }
    return true;
}

fn sameFlags(v: ?std.json.Value, flags: Flags) bool {
    const x = v orelse return false;
    if (x != .array or x.array.items.len != flags.len) return false;
    for (x.array.items, flags) |i, f| if (i != .string or !std.mem.eql(u8, i.string, f)) return false;
    return true;
}

fn sameText(v: ?std.json.Value, s: []const u8) bool {
    const x = v orelse return false;
    return x == .string and std.mem.eql(u8, x.string, s);
}

/// Where files are read from, if not from where they are.
pub const Files = struct {
    read: *const fn (*const Files, Allocator, path: []const u8) anyerror![]u8,
};

// What reads files for one of them, and takes what it says.
const Run = struct {
    client: host.Client = .{ .vtable = &.{ .write = write, .read = read, .save = save } },
    a: Allocator,
    out: std.ArrayList(u8) = .empty,
    err: std.ArrayList(u8) = .empty,
    result: ?[]const u8 = null, // the compiler's
    deps: std.StringArrayHashMapUnmanaged(Stamp) = .empty,
    // (the checker's: a file of annotations that isn't there is as an empty one)
    annotations: bool = false,
    from: ?*const Files = null,
    names: []const u8 = "", // what a base has: the file NAMES

    fn of(c: *host.Client) *Run {
        return @fieldParentPtr("client", c);
    }
    fn write(c: *host.Client, to: host.Stream, b: []const u8) void {
        const r = of(c);
        const all = if (to == .err) &r.err else &r.out;
        all.appendSlice(r.a, b) catch @panic("no memory");
    }
    fn read(c: *host.Client, a: Allocator, path: []const u8) anyerror![]u8 {
        const r = of(c);
        if (r.names.len > 0 and std.mem.eql(u8, path, NAMES)) return a.dupe(u8, r.names);
        // (stamped before it is read, so that a change meanwhile is noticed)
        const full = try files.resolve(r.a, path);
        const s = Stamp.of(full);
        const data = (if (r.from) |f| f.read(f, a, path) else files.read(a, path)) catch |e| {
            if (!r.annotations) return e;
            try r.deps.put(r.a, full, s);
            if (e == error.FileNotFound and (std.mem.endsWith(u8, path, ".ray_t") or std.mem.endsWith(u8, path, ".star_t"))) return a.alloc(u8, 0);
            return e;
        };
        try r.deps.put(r.a, full, s);
        return data;
    }
    fn save(c: *host.Client, a: Allocator, all: []const files.Output, _: host.Client.Writer) anyerror!?[]const u8 {
        const r = of(c);
        if (r.annotations) return if (r.from == null) files.writeAll(a, all) else null; // (its --hints=FILE)
        r.result = try r.a.dupe(u8, all[0].data);
        return null;
    }
};

const STORED = "compiler/stored.wasm";

pub const Tools = struct {
    a: Allocator, // (kept until the process ends)
    root: []const u8, // raisin's own directory
    engine: *engine.Engine,
    compiler: ?*engine.Module = null,
    other: bool = false, // is it another than raisin's own?
    compiler_bytes: []const u8 = "",
    compiler_id: []const u8 = "",
    base_bytes: []const u8 = "", // what programs are compiled against
    checker: ?*engine.Module = null,
    checker_bytes: []const u8 = "",
    checker_id: []const u8 = "",
    why: []const u8 = "", // of error.Failed: all that is to be said

    pub fn failed(t: *Tools, comptime f: []const u8, args: anytype) error{ Failed, OutOfMemory } {
        t.why = try std.fmt.allocPrint(t.a, f ++ "\n", args);
        return error.Failed;
    }

    /// The compiler to use, if it isn't raisin's own (--compiler).
    pub fn useCompiler(t: *Tools, bytes: []const u8) !void {
        t.other = true;
        return t.setCompiler(bytes);
    }

    fn setCompiler(t: *Tools, bytes: []const u8) !void {
        t.compiler_bytes = bytes;
        t.compiler_id = try hash(t.a, bytes);
    }

    pub fn hash(a: Allocator, bytes: []const u8) ![]const u8 {
        var h: [32]u8 = undefined;
        std.crypto.hash.sha2.Sha256.hash(bytes, &h, .{});
        return std.fmt.allocPrint(a, "{x}", .{h[0..8]});
    }

    /// Where src's Wasm is kept when compiled with flags (paths in flags left out).
    pub fn cachePath(t: *Tools, src: []const u8, flags: Flags) ![]const u8 {
        const a = t.a;
        var names: std.ArrayList([]const u8) = .empty;
        for (flags) |f| {
            const n = std.mem.sliceTo(if (std.mem.startsWith(u8, f, "--")) f[2..] else f, '=');
            for (names.items) |have| {
                if (std.mem.eql(u8, have, n)) break;
            } else try names.append(a, n);
        }
        std.mem.sort([]const u8, names.items, {}, struct {
            fn less(_: void, x: []const u8, y: []const u8) bool {
                return std.mem.lessThan(u8, x, y);
            }
        }.less);
        const full = try files.resolve(a, src);
        const file = std.fs.path.basename(full);
        const stem = if (std.mem.endsWith(u8, file, ".ray")) file[0 .. file.len - 4] else file;
        const tag = try std.mem.join(a, "-", names.items);
        return std.fmt.allocPrint(a, "{s}/" ++ CACHE_DIR ++ "/{s}{s}{s}.wasm", .{ std.fs.path.dirname(full).?, stem, if (tag.len > 0) "." else "", tag });
    }

    /// The program src, compiled if needed, with its base (wasm.zig's joined). error.Failed: t.why
    /// says why not.
    pub fn compile(t: *Tools, src: []const u8, flags: Flags) ![]const u8 {
        const names = wasm.custom(try t.base(), "raisin.names").?;
        const bytes = try t.compileAt(src, flags, try t.cachePath(src, flags), names);
        const own = wasm.without(bytes, SECTION);
        return wasm.joined(t.a, own, try t.base(), bytes[own.len..]);
    }

    /// The base (compiler/link.ray) of the programs that this compiles.
    pub fn base(t: *Tools) ![]const u8 {
        if (t.base_bytes.len == 0) {
            const lib = try std.fmt.allocPrint(t.a, "{s}/lib/base.ray", .{t.root});
            const bytes = try t.compileAt(lib, &.{}, try t.cachePath(lib, if (t.other) &.{"--whole-other"} else &.{"--whole"}), "");
            t.base_bytes = wasm.without(bytes, SECTION);
        }
        return t.base_bytes;
    }

    /// Nothing is to be compiled or checked for long: these programs and what they took is given back.
    pub fn rests(t: *Tools) void {
        for ([_]*?*engine.Module{ &t.compiler, &t.checker }) |m| if (m.*) |x| {
            x.unload();
            m.* = null;
        };
        t.engine.tidies();
    }

    /// The compiler, to run as any program.
    pub fn ownCompilerModule(t: *Tools) !*engine.Module {
        if (t.compiler_bytes.len == 0) try t.setCompiler(try t.ownCompiler());
        if (t.compiler == null) t.compiler = try t.load(t.compiler_bytes);
        return t.compiler.?;
    }

    // What the compiler made of src, which is kept at path without its base. names: what that has;
    // none: it is to have all itself.
    fn compileAt(t: *Tools, src: []const u8, flags: Flags, path: []const u8, names: []const u8) ![]const u8 {
        const a = t.a;
        if (!files.exists(src)) return t.failed("raisin: ENOENT: no such file or directory, stat '{s}'", .{src});
        if (t.compiler_bytes.len == 0) try t.setCompiler(try t.ownCompiler());
        const kept = files.read(a, path) catch "";
        if (header(a, kept)) |h| {
            if (sameText(h.get("compiler"), t.compiler_id) and sameText(h.get("name"), src) and
                sameFlags(h.get("flags"), flags) and fresh(h.get("deps") orelse .null)) return kept;
        }
        if (t.compiler == null) t.compiler = try t.load(t.compiler_bytes);
        var r = Run{ .a = a, .names = names };
        try t.compileWith(t.compiler.?, &r, src, try against(t.a, flags, names));
        const bytes = try withHeader(a, r.result.?, .{ .version = VERSION, .compiler = t.compiler_id, .name = src, .flags = flags, .deps = r.deps.values() });
        _ = files.replace(a, path, bytes); // (if it can't be kept, it is compiled again next time)
        return bytes;
    }

    fn against(a: Allocator, flags: Flags, names: []const u8) !Flags {
        return if (names.len == 0) flags else std.mem.concat(a, []const u8, &.{ &.{"--base=" ++ NAMES}, flags });
    }

    /// As compile, a program made of files from there, which isn't kept.
    pub fn compileFrom(t: *Tools, from: *const Files, src: []const u8, flags: Flags) ![]const u8 {
        if (t.compiler_bytes.len == 0) try t.setCompiler(try t.ownCompiler());
        if (t.compiler == null) t.compiler = try t.load(t.compiler_bytes);
        var r = Run{ .a = t.a, .from = from, .names = wasm.custom(try t.base(), "raisin.names").? };
        try t.compileWith(t.compiler.?, &r, src, try against(t.a, flags, r.names));
        return wasm.joined(t.a, r.result.?, try t.base(), "");
    }

    /// A check of such a program, with the checker's options.
    pub fn checkFrom(t: *Tools, from: *const Files, src: []const u8, options: Flags) !Checked {
        try t.readChecker();
        var r = Run{ .a = t.a, .annotations = true, .from = from };
        return t.runChecker(src, options, &r);
    }

    /// A check of file, with the checker's options (typecheck.zig).
    pub fn checkFile(t: *Tools, file: []const u8, options: Flags) !Checked {
        try t.readChecker();
        var r = Run{ .a = t.a, .annotations = true };
        return t.runChecker(file, options, &r);
    }

    /// raisin's own program in dir, whose functions are called by name
    /// (system/host.ray). In raisin's own dialect, with --test for
    /// test_catch, which gives them.
    pub fn system(t: *Tools, dir: []const u8) !*engine.Module {
        return t.load(try t.compile(try std.fmt.allocPrint(t.a, "{s}/{s}/main.ray", .{ t.root, dir }), &.{ "--test", "--recursion" }));
    }

    /// The one of the journal's programs with reactive variables that has this name.
    pub fn reactive(t: *Tools, name: []const u8) !*engine.Module {
        return t.load(try t.compile(try std.fmt.allocPrint(t.a, "{s}/journal/{s}.ray", .{ t.root, name }), &.{}));
    }

    /// Runs the compiler (or compiler/native.ray): what it makes is r.result.
    fn compileWith(t: *Tools, compiler: *engine.Module, r: *Run, src: []const u8, flags: Flags) !void {
        return t.compileTo(compiler, r, src, flags, "<output>");
    }

    fn compileTo(t: *Tools, compiler: *engine.Module, r: *Run, src: []const u8, flags: Flags, output: []const u8) !void {
        const status = try engine.Program.run(compiler, &r.client, try std.mem.concat(t.a, []const u8, &.{ flags, &.{ src, output } }), "main", &.{});
        if (status != 0 or r.result == null) {
            // "Error in fail: fail: <file>:L:C: msg" after a traceback through the
            // compiler's own source: keep just the message
            const mark = "Error in fail: fail: ";
            const text = std.mem.trim(u8, r.err.items, " \n");
            if (std.mem.indexOf(u8, text, mark)) |i| return t.failed("{s}", .{std.mem.sliceTo(text[i + mark.len ..], '\n')});
            if (text.len > 0) return t.failed("{s}", .{text});
            return t.failed("compiler exited with status {d}", .{status});
        }
    }

    /// src as Zig, for native.zig, as the unit of that name: the base, or a program compiled against it.
    pub fn translate(t: *Tools, src: []const u8, flags: Flags, unit: []const u8) ![]const u8 {
        const own = try std.fmt.allocPrint(t.a, "{s}/compiler/native.ray", .{t.root});
        const translator = try t.load(try t.compile(own, &TOOL_FLAGS));
        var r = Run{ .a = t.a, .names = if (std.mem.eql(u8, unit, "base")) "" else wasm.custom(try t.base(), "raisin.names").? };
        try t.compileTo(translator, &r, src, try against(t.a, flags, r.names), try std.fmt.allocPrint(t.a, "{s}.zig", .{unit}));
        return r.result.?;
    }

    /// What makes one program after another for quick.zig: the translator, or the compiler (null), is loaded once.
    pub fn nativeCompiler(t: *Tools) !*engine.Module {
        return t.load(try t.compile(try std.fmt.allocPrint(t.a, "{s}/compiler/native.ray", .{t.root}), &TOOL_FLAGS));
    }
    pub fn makeWith(t: *Tools, with: ?*engine.Module, src: []const u8, flags: Flags, unit: []const u8) ![]const u8 {
        if (!files.exists(src)) return t.failed("raisin: ENOENT: no such file or directory, stat '{s}'", .{src});
        var r = Run{ .a = t.a, .names = if (std.mem.eql(u8, unit, "base.quick")) "" else wasm.custom(try t.base(), "raisin.names").? };
        try t.compileTo(with orelse try t.ownCompilerModule(), &r, src, try against(t.a, flags, r.names), try std.fmt.allocPrint(t.a, "{s}.zig", .{unit}));
        return r.result.?;
    }

    /// Runs the program made so, without its base; what it printed.
    pub fn runHere(t: *Tools, bytes: []const u8) ![]const u8 {
        var r = Run{ .a = t.a };
        _ = try engine.Program.run(try t.load(try wasm.joined(t.a, bytes, try t.base(), "")), &r.client, &.{}, "main", &.{});
        return std.mem.concat(t.a, u8, &.{ r.out.items, r.err.items });
    }

    pub fn load(t: *Tools, bytes: []const u8) !*engine.Module {
        var why: []const u8 = "";
        return t.engine.load(bytes, &why) catch return t.failed("raisin: {s}", .{why});
    }

    // compiler/main.ray, compiled by the stored compiler (tools/stored_compiler.mjs).
    // Others that want it at the same time wait for the one that makes it.
    fn ownCompiler(t: *Tools) ![]const u8 {
        const a = t.a;
        const dir = try std.fmt.allocPrint(a, "{s}/compiler/" ++ CACHE_DIR, .{t.root});
        const path = try std.fmt.allocPrint(a, "{s}/main.recursion.starlarkcompat.wasm", .{dir});
        const lock = try std.fmt.allocPrint(a, "{s}.lock", .{path});
        const cwd = std.Io.Dir.cwd();
        try cwd.createDirPath(files.io, dir);
        const began = files.now();
        var locked = false;
        defer if (locked) files.remove(lock);
        while (true) {
            var deps: std.ArrayList(Stamp) = .empty; // (stamped before compiling, so an edit meanwhile recompiles next time)
            for ([_][]const u8{ "compiler", "lib" }) |d| try t.sources(try std.fmt.allocPrint(a, "{s}/{s}", .{ t.root, d }), &deps);
            try deps.append(a, .of(try std.fmt.allocPrint(a, "{s}/" ++ STORED, .{t.root})));
            const kept = files.read(a, path) catch "";
            if (header(a, kept)) |h| if (sameText(h.get("compiler"), STORED) and sameStamps(h.get("deps"), deps.items)) return kept;
            if (!locked) {
                if (cwd.createFile(files.io, lock, .{ .exclusive = true })) |f| {
                    f.close(files.io);
                    locked = true;
                    continue;
                } else |e| if (e != error.PathAlreadyExists) return e;
                try std.Io.sleep(files.io, .fromMilliseconds(100), .awake);
                if (files.now() - began > 300 * std.time.ns_per_s) files.remove(lock); // a builder that died: take over
                continue;
            }
            var why: []const u8 = "";
            const stored = files.read(a, try std.fmt.allocPrint(a, "{s}/" ++ STORED, .{t.root})) catch |e| return t.failed("raisin: {s}/" ++ STORED ++ ": {s}", .{ t.root, files.why(e) });
            const with = t.engine.load(stored, &why) catch return t.failed("raisin: {s}", .{why});
            var own = Own{ .root = t.root };
            var r = Run{ .a = a, .from = &own.files };
            t.compileWith(with, &r, "compiler/main.ray", &TOOL_FLAGS) catch |e| return if (e == error.Failed) t.failed("raisin: compiling the compiler failed: {s}", .{t.why}) else e;
            const bytes = try withHeader(a, r.result.?, .{ .version = VERSION, .compiler = STORED, .name = "compiler/main.ray", .flags = TOOL_FLAGS, .deps = deps.items });
            _ = files.replace(a, path, bytes);
            return bytes;
        }
    }

    // raisin's own files, by their names in its directory.
    const Own = struct {
        files: Files = .{ .read = read },
        root: []const u8,

        fn read(f: *const Files, a: Allocator, path: []const u8) anyerror![]u8 {
            const o: *const Own = @fieldParentPtr("files", f);
            return files.read(a, try std.fmt.allocPrint(a, "{s}/{s}", .{ o.root, path }));
        }
    };

    fn sameStamps(v: ?std.json.Value, deps: []const Stamp) bool {
        const x = v orelse return false;
        if (x != .array or x.array.items.len != deps.len) return false;
        for (x.array.items, deps) |i, d| if (!d.same(i)) return false;
        return true;
    }

    // The .ray files in dir and below it.
    fn sources(t: *Tools, dir: []const u8, out: *std.ArrayList(Stamp)) !void {
        for (try files.list(t.a, dir)) |e| {
            const path = try std.fmt.allocPrint(t.a, "{s}/{s}", .{ dir, e.name });
            if (e.kind == .directory and !std.mem.eql(u8, e.name, CACHE_DIR)) try t.sources(path, out);
            if (e.kind == .file and std.mem.endsWith(u8, e.name, ".ray")) try out.append(t.a, .of(path));
        }
    }

    // ---- the type checker

    pub const Checked = struct { status: enum { fine, errors, failed } = .fine, text: []const u8 = "" };

    /// Check file with the checker's options. text: what is wrong with it; if
    /// nothing is, what the checker printed.
    fn runChecker(t: *Tools, file: []const u8, options: Flags, deps: *Run) !Checked {
        const a = t.a;
        if (t.checker == null) t.checker = try t.load(t.checker_bytes);
        deps.out = .empty;
        deps.err = .empty;
        const status = try engine.Program.run(t.checker.?, &deps.client, try std.mem.concat(a, []const u8, &.{ options, &.{ "--start=*", file } }), "main", &.{});
        const out = deps.out.items;
        if (status == 0) return .{ .text = out };
        // The checker ends with fail("typecheck: N type errors in file") after
        // printing them; a syntax error is a fail("file:line:col: message").
        // Anything else is the checker's own failure: show all of it.
        const all = std.mem.trimEnd(u8, deps.err.items, " \n");
        const last = all[if (std.mem.lastIndexOfScalar(u8, all, '\n')) |i| i + 1 else 0..];
        for ([_][]const u8{ "Error in fail: fail: ", "Error in fail: ", "Error: fail: ", "Error: " }) |p| {
            if (status != 1 or !std.mem.startsWith(u8, last, p)) continue;
            var m = last[p.len..];
            if (std.mem.startsWith(u8, m, "typecheck: ") and std.mem.indexOf(u8, m, " type error") != null) {
                m = m["typecheck: ".len..];
            } else if (!isPlace(m)) break;
            return .{ .status = .errors, .text = try std.fmt.allocPrint(a, "{s}{s}\n", .{ out, m }) };
        }
        return .{ .status = .failed, .text = try std.mem.concat(a, u8, &.{ out, deps.err.items }) };
    }

    /// What program file, which passed the check, defines (typecheck/definitions.ray): JSON.
    pub fn definitions(t: *Tools, file: []const u8, options: Flags) ![]const u8 {
        try t.readChecker();
        var r = Run{ .a = t.a, .annotations = true };
        const got = try t.runChecker(file, try std.mem.concat(t.a, []const u8, &.{ &.{ "--print", "--definitions" }, options }), &r);
        return if (got.status == .fine) got.text else t.failed("{s}", .{got.text});
    }

    // "file:12: ..." or "file:12:3: ..."
    fn isPlace(s: []const u8) bool {
        const file = std.mem.indexOfScalar(u8, s, ':') orelse return false;
        if (file == 0 or std.mem.indexOfScalar(u8, s[0..file], ' ') != null) return false;
        const end = std.mem.indexOfPos(u8, s, file, ": ") orelse return false;
        for (s[file + 1 .. end]) |c| if (!std.ascii.isDigit(c) and c != ':') return false;
        return end > file + 1;
    }

    /// The checker's options for the .html files in dir (a server's templates).
    pub fn formOptions(t: *Tools, dir: []const u8) !Flags {
        var out: std.ArrayList([]const u8) = .empty;
        for (try files.list(t.a, dir)) |e| {
            const path = try std.fs.path.resolve(t.a, &.{ dir, e.name });
            const st = files.stat(path) orelse continue;
            if (std.mem.endsWith(u8, e.name, ".html") and st.kind == .file) try out.append(t.a, try std.fmt.allocPrint(t.a, "--form={s}", .{path}));
        }
        return out.items;
    }

    /// The checker's options, of a program compiled with flags and served with forms' templates.
    pub fn checkOptions(t: *Tools, flags: Flags, forms: ?[]const u8) !Flags {
        return ownOptions(t.a, flags, if (forms) |d| try t.formOptions(d) else &.{});
    }

    fn ownOptions(a: Allocator, flags: Flags, forms: Flags) !Flags {
        var out: std.ArrayList([]const u8) = .empty;
        for (flags) |f| if (std.mem.startsWith(u8, f, "--descriptor_set=") or std.mem.eql(u8, f, "--starlarkcompat")) try out.append(a, f);
        try out.appendSlice(a, forms);
        return out.items;
    }

    fn readChecker(t: *Tools) !void {
        if (t.checker_bytes.len > 0) return;
        // (by raisin's own compiler, whatever compiles the program)
        var own = Tools{ .a = t.a, .root = t.root, .engine = t.engine };
        t.checker_bytes = own.compile(try std.fmt.allocPrint(t.a, "{s}/typecheck/main.ray", .{t.root}), &TOOL_FLAGS) catch |e| {
            t.why = own.why;
            return e;
        };
        t.checker_id = try hash(t.a, t.checker_bytes);
    }

    pub fn ownChecker(t: *Tools) !*engine.Module {
        try t.readChecker();
        if (t.checker == null) t.checker = try t.load(t.checker_bytes);
        return t.checker.?;
    }

    /// Check program file, to be compiled with flags, if it has reactive
    /// variables. A check that passed is remembered, with its warnings, which
    /// are the text then.
    pub fn check(t: *Tools, file: []const u8, flags: Flags, forms: Flags) !Checked {
        const a = t.a;
        try t.readChecker();
        const plain = try ownOptions(a, flags, forms);
        const options = try std.mem.concat(a, []const u8, &.{ &.{ "--print", "--reactive_only" }, plain });
        const wasm_path = try t.cachePath(file, flags);
        const path = try std.fmt.allocPrint(a, "{s}.check.json", .{wasm_path[0 .. wasm_path.len - ".wasm".len]});
        if (t.remembered(path, file, options)) |w| return .{ .text = w };
        std.Io.Dir.cwd().createDirPath(files.io, std.fs.path.dirname(path).?) catch {};
        var r = Run{ .a = a, .annotations = true };
        const res = try t.runChecker(file, options, &r);
        if (res.status != .fine) return res;
        const warnings = try warningsIn(a, res.text);
        var text: std.Io.Writer.Allocating = .init(a);
        try std.json.Stringify.value(.{ .checker = t.checker_id, .name = file, .options = options, .deps = r.deps.values(), .warnings = warnings }, .{}, &text.writer);
        _ = files.replace(a, path, text.written());
        return .{ .text = warnings };
    }

    // The warnings of a check that passed, if nothing changed since.
    fn remembered(t: *Tools, path: []const u8, file: []const u8, options: Flags) ?[]const u8 {
        const text = files.read(t.a, path) catch return null;
        const v = std.json.parseFromSliceLeaky(std.json.Value, t.a, text, .{}) catch return null;
        if (v != .object) return null;
        const h = v.object;
        const w = h.get("warnings") orelse return null;
        const same = sameText(h.get("checker"), t.checker_id) and sameText(h.get("name"), file) and sameFlags(h.get("options"), options) and
            w == .string and fresh(h.get("deps") orelse .null);
        return if (same) w.string else null;
    }
};

// The warnings in what the checker printed: the comments after its header's,
// without the "# ".
fn warningsIn(a: Allocator, out: []const u8) ![]const u8 {
    var found: std.ArrayList(u8) = .empty;
    var lines = std.mem.splitScalar(u8, out, '\n');
    while (lines.next()) |l| {
        if (!std.mem.startsWith(u8, l, "#")) break;
        if (l.len < 2) continue;
        const text = l[2..];
        const at = std.mem.indexOfScalar(u8, text, ' ') orelse text.len;
        if (found.items.len == 0 and !(Tools.isPlace(text) and std.mem.startsWith(u8, text[at..], " warning: "))) continue;
        try found.appendSlice(a, text);
        try found.append(a, '\n');
    }
    return found.items;
}

/// The files that compiled bytes were made of (by this).
pub fn sourcesOf(a: Allocator, bytes: []const u8) ![]const []const u8 {
    var out: std.ArrayList([]const u8) = .empty;
    const h = header(a, bytes) orelse return &.{};
    const deps = h.get("deps") orelse return &.{};
    for (deps.array.items) |d| try out.append(a, d.array.items[0].string);
    return out.items;
}

fn header(a: Allocator, bytes: []const u8) ?std.json.ObjectMap {
    if (bytes.len < 8) return null;
    const text = wasm.custom(bytes, SECTION) orelse return null;
    const v = std.json.parseFromSliceLeaky(std.json.Value, a, text, .{}) catch return null;
    if (v != .object) return null;
    const version = v.object.get("version") orelse return null;
    return if (version == .integer and version.integer == VERSION) v.object else null;
}

fn withHeader(a: Allocator, bytes: []const u8, h: anytype) ![]const u8 {
    var out: std.Io.Writer.Allocating = .init(a);
    try out.writer.writeAll(bytes);
    try wasm.section(&out.writer, SECTION, try std.json.Stringify.valueAlloc(a, h, .{}));
    return out.written();
}
