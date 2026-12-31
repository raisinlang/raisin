//! Runs compiled programs (WebAssembly) in V8, for host.zig.
const std = @import("std");
const v8 = @import("v8.zig");
const wasm = @import("wasm.zig");
const host = @import("host.zig");

const gpa = std.heap.c_allocator;
extern "c" fn malloc_trim(pad: usize) c_int;
const Value = v8.Value;
const Host = host.Host(Program);

/// (Its pages are only taken when used.) starlark-go allows 100,000 nested calls (then "Starlark stack overflow",
/// which the compiled code checks itself), far more than a main thread's
/// stack holds: programs run in a thread with this much.
pub const STACK = 512 << 20;

/// What a thread needs to run programs. It stays entered.
pub const Engine = struct {
    isolate: *v8.Isolate,
    context: *const Value,
    undef: *const Value,
    outer: [3]usize = undefined, // the scope of what is made outside calls
    scripts: std.AutoHashMapUnmanaged(c_int, bool) = .empty, // of modules, by V8's number for each: is it a base?
    bases: std.ArrayList(*Module) = .empty, // that programs were compiled against

    /// For the thread that calls this, which has STACK bytes of stack left.
    pub fn init() *Engine {
        const e = gpa.create(Engine) catch @panic("no memory");
        const here = @intFromPtr(&e);
        const i = v8.newIsolate(here - STACK + (1 << 20), 0);
        v8.v8__Isolate__Enter(i);
        v8.v8__HandleScope__CONSTRUCT(&e.outer, i);
        const c = v8.v8__Context__New(i, null, null, null);
        v8.v8__Context__Enter(c);
        e.* = .{ .isolate = i, .context = c, .undef = v8.v8__Undefined(i), .outer = e.outer };
        // (of errors that V8 makes itself, a stack overflow say)
        e.script("Error.stackTraceLimit = 200000");
        return e;
    }

    /// Gives back what isn't used any more: what checked and compiled programs took, say. (It takes some 50 ms.)
    pub fn tidies(e: *Engine) void {
        v8.v8__Isolate__LowMemoryNotification(e.isolate);
        if (@import("builtin").abi.isGnu()) _ = malloc_trim(0);
    }

    fn script(e: *Engine, source: []const u8) void {
        var origin: [16]usize = undefined;
        v8.v8__ScriptOrigin__CONSTRUCT(&origin, e.string("raisin"), 0, 0, false, -1, null, false, false, false, null);
        const s = v8.v8__Script__Compile(e.context, e.string(source), &origin) orelse unreachable;
        _ = v8.v8__Script__Run(s, e.context);
    }

    fn string(e: *Engine, s: []const u8) *const Value {
        return v8.v8__String__NewFromUtf8(e.isolate, s.ptr, 0, @intCast(s.len)) orelse @panic("a string too long for V8");
    }

    fn get(e: *Engine, o: *const Value, name: []const u8) ?*const Value {
        const v = v8.v8__Object__Get(o, e.context, e.string(name)) orelse return null;
        return if (v8.v8__Value__IsUndefined(v)) null else v;
    }

    fn text(e: *Engine, a: std.mem.Allocator, v: *const Value) ![]u8 {
        const s = v8.v8__Value__ToString(v, e.context) orelse return a.dupe(u8, "?");
        const buf = try a.alloc(u8, @intCast(v8.v8__String__Utf8Length(s, e.isolate)));
        return buf[0..v8.v8__String__WriteUtf8_v2(s, e.isolate, buf.ptr, buf.len, 0, null)];
    }

    fn offsets(e: *Engine, a: std.mem.Allocator, t: *const v8.Trace, based: bool) ![]u32 {
        const all = try a.alloc(u32, @intCast(v8.v8__StackTrace__GetFrameCount(t)));
        var n: usize = 0;
        for (0..all.len) |i| {
            const scope = Scope.enter(e.isolate);
            defer scope.leave();
            const f = v8.v8__StackTrace__GetFrame(t, e.isolate, @intCast(i));
            if (!v8.v8__StackFrame__IsWasm(f)) continue;
            all[n] = @intCast(v8.v8__StackFrame__GetColumn(f) - 1); // (columns begin at 1)
            if (based and try e.inBase(f)) all[n] |= wasm.Debug.BASE;
            n += 1;
        }
        return all[0..n];
    }

    // V8's name of a module is "wasm://wasm/NAME-HASH", and a base's own name raisin.base.
    const BASE_NAME = "wasm/raisin.base";

    fn inBase(e: *Engine, f: *const v8.Frame) !bool {
        const known = try e.scripts.getOrPut(gpa, v8.v8__StackFrame__GetScriptId(f));
        if (!known.found_existing) {
            const name = if (v8.v8__StackFrame__GetScriptNameOrSourceURL(f)) |x| try e.text(gpa, x) else "";
            defer gpa.free(name);
            known.value_ptr.* = std.mem.indexOf(u8, name, BASE_NAME) != null;
        }
        return known.value_ptr.*;
    }

    /// A program's bytes, to make programs of. They must stay. The base that it was compiled against
    /// is in them (wasm.zig's joined), unless it has all itself, as the compiler does.
    pub fn load(e: *Engine, bytes: []const u8, why: *[]const u8) !*Module {
        const base = wasm.custom(bytes, wasm.JOINED) orelse return e.loadOne(bytes, why);
        const m: *Module = for (e.bases.items) |b| {
            if (std.mem.eql(u8, b.bytes, base)) break b;
        } else blk: {
            const b = try e.loadOne(try gpa.dupe(u8, base), why);
            try e.bases.append(gpa, b);
            break :blk b;
        };
        return e.loadWith(wasm.without(bytes, wasm.JOINED), m, why);
    }

    /// A program that was compiled against base.
    pub fn loadWith(e: *Engine, bytes: []const u8, base: *Module, why: *[]const u8) !*Module {
        const m = try e.loadOne(bytes, why);
        try m.debug.against(gpa, &base.debug);
        m.base = base;
        return m;
    }

    fn loadOne(e: *Engine, bytes: []const u8, why: *[]const u8) !*Module {
        const scope = Scope.enter(e.isolate);
        defer scope.leave();
        var t = Try.enter(e.isolate);
        defer t.leave();
        const compiled = v8.v8__WasmModuleObject__Compile(e.isolate, bytes.ptr, bytes.len) orelse {
            why.* = if (t.exception()) |x| try std.fmt.allocPrint(gpa, "invalid module: {s}", .{try e.errorText(gpa, x)}) else "invalid module";
            return error.InvalidModule;
        };
        const m = try gpa.create(Module);
        m.* = .{ .engine = e, .bytes = bytes, .compiled = v8.v8__Global__New(e.isolate, compiled), .debug = try .read(gpa, bytes) };
        return m;
    }

    fn errorText(e: *Engine, a: std.mem.Allocator, x: *const Value) ![]const u8 {
        if (v8.v8__Value__IsObject(x)) if (e.get(x, "message")) |m| return e.text(a, m);
        return e.text(a, x);
    }
};

const Scope = struct {
    room: [3]usize,

    // (V8 keeps no pointer to it, so that it may be moved)
    fn enter(i: *v8.Isolate) Scope {
        var s: Scope = undefined;
        v8.v8__HandleScope__CONSTRUCT(&s.room, i);
        return s;
    }
    fn leave(s: Scope) void {
        var own = s;
        v8.v8__HandleScope__DESTRUCT(&own.room);
    }
};

const Try = struct {
    room: *[6]usize,

    // (V8 does keep a pointer to this one)
    inline fn enter(i: *v8.Isolate) Try {
        const t = Try{ .room = gpa.create([6]usize) catch @panic("no memory") };
        v8.v8__TryCatch__CONSTRUCT(t.room, i);
        return t;
    }
    fn leave(t: *Try) void {
        v8.v8__TryCatch__DESTRUCT(t.room);
        gpa.destroy(t.room);
    }
    fn exception(t: *Try) ?*const Value {
        return v8.v8__TryCatch__Exception(t.room);
    }
};

pub const Module = struct {
    engine: *Engine,
    bytes: []const u8,
    compiled: *const Value,
    debug: wasm.Debug,
    base: ?*Module = null, // what it was compiled against (compiler/link.ray)

    /// No more programs are made of it. (Those that there are go on.)
    pub fn unload(m: *Module) void {
        v8.v8__Global__Reset(m.compiled);
    }

    fn program(m: *Module, client: *host.Client, args: []const []const u8) !*Program {
        const p = try gpa.create(Program);
        p.* = .{ .engine = m.engine, .debug = &m.debug, .host = .{ .engine = p, .client = client, .args = args } };
        return p;
    }
};

pub const Program = struct {
    pub const Ref = *const Value;

    engine: *Engine,
    debug: *const wasm.Debug,
    exports: ?*const Value = null, // (a global, as mem is, and what host.zig holds)
    base: ?*const Value = null, // the exports of its base, if it has one
    mem: ?*const Value = null,
    host: Host,
    gives: ?*Values = null, // what its change feed is about goes there, not as text
    reads: ?*Values = null, // those of another program, that it is given

    /// Values that a program gives another one in the same thread, which has
    /// the same types of values.
    pub const Values = struct {
        engine: *Engine,
        list: std.ArrayList(Ref) = .empty, // globals, by number
        program: ?*Program = null, // that gives them

        /// Do they have the same types (lib/wasm.ray's group_types)?
        pub fn shared(x: *const Module, y: *const Module) bool {
            const types = wasm.custom(x.bytes, "raisin.values") orelse return false;
            return std.mem.eql(u8, types, wasm.custom(y.bytes, "raisin.values") orelse return false);
        }

        pub fn add(x: *Values, v: Ref) !i32 {
            try x.list.append(gpa, v8.v8__Global__New(x.engine.isolate, v));
            return @intCast(x.list.items.len - 1);
        }

        pub fn clear(x: *Values) void {
            for (x.list.items) |v| v8.v8__Global__Reset(v);
            x.list.clearRetainingCapacity();
        }

        // null: it threw
        pub fn text(x: *const Values, by: *Program, v: Ref) ?Ref {
            const e = by.engine;
            const f = x.program.?.given("reactive_text").?;
            return v8.v8__Function__Call(f, e.context, e.undef, 1, &.{v});
        }
    };

    /// Run an export of a module: the exit status. 0: ok; 1: a Starlark
    /// error, or exit(1); 3: an internal error (a Wasm trap); 2: there is no
    /// such export.
    pub fn run(m: *Module, client: *host.Client, args: []const []const u8, name: []const u8, ints: []const i64) !i32 {
        const scope = Scope.enter(m.engine.isolate);
        defer scope.leave();
        const p = try m.program(client, args);
        defer p.close();
        p.host.outer = try p.depth();
        return p.begin(m, name, ints);
    }

    /// A program that is kept, for again (client.keeps); status: what its top
    /// level ended with. null: it can't be called.
    pub fn open(m: *Module, client: *host.Client, args: []const []const u8, status: *i32) !?*Program {
        return openWith(m, client, args, .{}, status);
    }

    /// values: what it gives, or is given by another.
    pub fn openWith(m: *Module, client: *host.Client, args: []const []const u8, values: struct { gives: ?*Values = null, reads: ?*Values = null }, status: *i32) !?*Program {
        const scope = Scope.enter(m.engine.isolate);
        defer scope.leave();
        const p = try m.program(client, args);
        p.gives = values.gives;
        p.reads = values.reads;
        if (p.gives) |x| x.program = p;
        p.host.outer = try p.depth();
        status.* = try p.begin(m, "main", &.{});
        if (status.* == 0 and p.host.kept_call != null) return p;
        p.close();
        return null;
    }

    pub fn close(p: *Program) void {
        for ([_]?*const Value{ p.exports, p.base, p.mem, p.host.kept_call }) |g| if (g) |x| v8.v8__Global__Reset(x);
        p.host.deinit();
        gpa.destroy(p);
    }

    /// Calls what the program gave to be called; the exit status.
    pub fn again(p: *Program) !i32 {
        const e = p.engine;
        const scope = Scope.enter(e.isolate);
        defer scope.leave();
        var t = Try.enter(e.isolate);
        defer t.leave();
        p.host.outer = try p.depth();
        const f = p.given(if (p.host.client.keeps == .entry) "test_call0" else "reactive_call0").?;
        if (v8.v8__Function__Call(f, e.context, e.undef, 1, &.{p.host.kept_call.?}) == null) return p.stopped(&t);
        return 0;
    }

    // What it, or else its base, exports as name.
    fn given(p: *Program, name: []const u8) ?*const Value {
        return p.engine.get(p.exports.?, name) orelse p.engine.get(p.base orelse return null, name);
    }

    // How many calls of programs there are on the stack (this one's are the next).
    fn depth(p: *Program) !usize {
        const all = try p.stack(gpa, 200000);
        defer gpa.free(all);
        return all.len;
    }

    fn begin(p: *Program, m: *Module, name: []const u8, ints: []const i64) !i32 {
        const e = p.engine;
        const client = p.host.client;
        var t = Try.enter(e.isolate);
        defer t.leave();
        var gets = p.imports();
        const wa = e.get(v8.v8__Context__Global(e.context), "WebAssembly").?;
        const Instance = e.get(wa, "Instance").?;
        if (m.base) |b| {
            const base = v8.v8__Function__NewInstance(Instance, e.context, 2, &.{ b.compiled, gets }) orelse return p.stopped(&t);
            p.base = v8.v8__Global__New(e.isolate, e.get(base, "exports").?);
            gets = v8.v8__Object__New(e.isolate);
            _ = v8.v8__Object__Set(gets, e.context, e.string("base"), p.base.?);
        }
        const instance = v8.v8__Function__NewInstance(Instance, e.context, 2, &.{ m.compiled, gets }) orelse return p.stopped(&t);
        p.exports = v8.v8__Global__New(e.isolate, e.get(instance, "exports").?);
        if (p.given("memory")) |x| p.mem = v8.v8__Global__New(e.isolate, x);
        const f = p.given(name) orelse {
            client.vtable.write(client, .err, try std.fmt.allocPrint(gpa, "no exported function \"{s}\"\n", .{name}));
            return 2;
        };
        const result = p.with(f, ints, false) orelse blk: {
            // (an export that takes 64-bit integers wants JavaScript's BigInt)
            const x = t.exception() orelse return 3;
            if (ints.len == 0 or v8.v8__Value__IsExternal(x)) return p.stopped(&t);
            const why = try e.errorText(gpa, x);
            defer gpa.free(why);
            if (!std.mem.startsWith(u8, why, "Cannot convert")) return p.stopped(&t);
            v8.v8__TryCatch__Reset(t.room);
            break :blk p.with(f, ints, true) orelse return p.stopped(&t);
        };
        if (!v8.v8__Value__IsUndefined(result)) {
            const s = try e.text(gpa, result);
            defer gpa.free(s);
            client.vtable.write(client, .out, s);
            client.vtable.write(client, .out, "\n");
        }
        return 0;
    }

    fn with(p: *Program, f: *const Value, ints: []const i64, big: bool) ?*const Value {
        const i = p.engine.isolate;
        var values: [16]*const Value = undefined;
        for (values[0..ints.len], ints) |*v, n| v.* = if (big) v8.v8__BigInt__New(i, n) else v8.v8__Integer__New(i, @truncate(n));
        return v8.v8__Function__Call(f, p.engine.context, p.engine.undef, @intCast(ints.len), &values);
    }

    // What ended the program: its exit status.
    fn stopped(p: *Program, t: *Try) !i32 {
        const e = p.engine;
        const x = t.exception() orelse return 3;
        if (v8.v8__Value__IsExternal(x)) return p.host.report(@ptrCast(@alignCast(v8.v8__External__Value(x))));
        // (its stack, as text: "    at f_f (wasm://wasm/0005354e:wasm-function[634]:0xd977)" for a call)
        var where: std.ArrayList(u32) = .empty;
        if (v8.v8__Value__IsObject(x)) if (e.get(x, "stack")) |s| {
            var lines = std.mem.splitScalar(u8, try e.text(gpa, s), '\n');
            while (lines.next()) |l| {
                const at = std.mem.indexOf(u8, l, ":wasm-function[") orelse continue;
                const hex = std.mem.indexOfPos(u8, l, at, "]:0x") orelse continue;
                const offset = std.fmt.parseInt(u32, std.mem.sliceTo(l[hex + 4 ..], ')'), 16) catch continue;
                try where.append(gpa, if (p.base != null and std.mem.indexOf(u8, l, Engine.BASE_NAME) != null) offset | wasm.Debug.BASE else offset);
            }
        };
        return p.host.reportTrap(try e.errorText(gpa, x), where.items);
    }

    // ---- for host.zig

    pub fn hold(p: *Program, f: Ref) Ref {
        return v8.v8__Global__New(p.engine.isolate, f);
    }

    pub fn memory(p: *Program) []u8 {
        const b = v8.v8__WasmMemoryObject__Buffer(p.mem.?);
        return v8.v8__ArrayBuffer__Data(b)[0..v8.v8__ArrayBuffer__ByteLength(b)];
    }

    pub fn stack(p: *Program, a: std.mem.Allocator, limit: usize) ![]u32 {
        const e = p.engine;
        return e.offsets(a, v8.v8__StackTrace__CurrentStackTrace(e.isolate, @intCast(limit)), p.base != null);
    }

    pub fn callnames(p: *Program, a: std.mem.Allocator) ![]const []const u8 {
        const e = p.engine;
        const count = p.given("callname_count") orelse return &.{};
        const n = v8.v8__Function__Call(count, e.context, e.undef, 0, &.{}) orelse return &.{};
        const names = try a.alloc([]const u8, @intCast(v8.v8__Int32__Value(n)));
        if (names.len == 0) return names;
        const name = p.given("callname_get").?;
        for (names, 0..) |*out, i| {
            const len = v8.v8__Function__Call(name, e.context, e.undef, 1, &.{v8.v8__Integer__New(e.isolate, @intCast(i))}) orelse return &.{};
            out.* = try a.dupe(u8, p.memory()[0..@intCast(v8.v8__Int32__Value(len))]);
        }
        return names;
    }

    pub fn call(p: *Program, name: []const u8, f: Ref) host.Stop!?*const host.Raised {
        const e = p.engine;
        var t = Try.enter(e.isolate);
        defer t.leave();
        if (v8.v8__Function__Call(p.given(name).?, e.context, e.undef, 1, &.{f}) != null) return null;
        const x = t.exception() orelse return error.Passing;
        if (v8.v8__Value__IsExternal(x)) {
            const r: *const host.Raised = @ptrCast(@alignCast(v8.v8__External__Value(x)));
            if (host.caught(r)) return r;
        }
        _ = v8.v8__TryCatch__ReThrow(t.room);
        return error.Passing;
    }

    pub fn matches(p: *Program, pattern: []const u8, s: []const u8) host.Stop!bool {
        const e = p.engine;
        // Go's regexp syntax, as far as JavaScript's RegExp shares it
        var own: std.ArrayList(u8) = .empty;
        defer own.deinit(gpa);
        var i: usize = 0;
        while (i < pattern.len) : (i += 1) {
            try own.append(gpa, pattern[i]);
            if (pattern[i] != '\\' or i + 1 >= pattern.len) continue;
            i += 1;
            try own.append(gpa, pattern[i]);
            if ((pattern[i] | 32) == 'p' and i + 1 < pattern.len and std.ascii.isUpper(pattern[i + 1])) {
                i += 1;
                try own.appendSlice(gpa, &.{ '{', pattern[i], '}' });
            }
        }
        var t = Try.enter(e.isolate);
        defer t.leave();
        const UNICODE = 1 << 4;
        const re = v8.v8__RegExp__New(e.context, e.string(own.items), UNICODE) orelse
            v8.v8__RegExp__New(e.context, e.string(own.items), 0) orelse return p.host.broken("not a regular expression");
        const found = v8.v8__RegExp__Exec(re, e.context, e.string(s)) orelse return false;
        return !v8.v8__Value__IsNull(found);
    }

    // {host: {write, ...}}: all that host.zig has.
    fn imports(p: *Program) *const Value {
        const e = p.engine;
        const all = v8.v8__Object__New(e.isolate);
        const self = v8.v8__External__New(e.isolate, p);
        inline for (NAMES) |name| {
            const f = v8.v8__Function__New(e.context, wrapped(name), self, 0, 0, 0).?;
            _ = v8.v8__Object__Set(all, e.context, e.string(name), f);
        }
        const out = v8.v8__Object__New(e.isolate);
        _ = v8.v8__Object__Set(out, e.context, e.string("host"), all);
        return out;
    }
};

const NAMES = [_][]const u8{
    "write",       "exit",        "fail",        "caught",     "report_error", "caught_file", "caught_col", "txn",
    "file_size",   "file_chunk",  "out_begin",   "out_end",    "arg_count",    "arg_len",     "arg_copy",   "float_fmt",
    "float_parse", "float_mod",   "floateq",     "time_query", "read_line",    "try_call",    "catch",      "test_error",
    "matches",     "print_i32",   "print_i64",   "keep",       "told",       "value",        "value_text",
};

/// A host function as V8 calls it.
fn wrapped(comptime name: []const u8) v8.Callback {
    const f = @field(Host, name);
    const F = @typeInfo(@TypeOf(f)).@"fn";
    return struct {
        fn callback(info: *const v8.Info) callconv(.c) void {
            const p: *Program = @ptrCast(@alignCast(v8.v8__External__Value(v8.v8__FunctionCallbackInfo__Data(info))));
            var args: std.meta.ArgsTuple(@TypeOf(f)) = undefined;
            args[0] = &p.host;
            inline for (F.param_types[1..], 1..) |T, i| {
                const v = v8.v8__FunctionCallbackInfo__Get(info, i - 1);
                args[i] = switch (T.?) {
                    i32 => v8.v8__Int32__Value(v),
                    f64 => v8.v8__Number__Value(v),
                    i64 => blk: {
                        var whole: bool = undefined;
                        break :blk v8.v8__BigInt__Int64Value(v, &whole);
                    },
                    else => v,
                };
            }
            const got = @call(.auto, f, args);
            const result = if (@typeInfo(@TypeOf(got)) == .error_union) got catch |e| return thrown(p, e) else got;
            var out = v8.v8__FunctionCallbackInfo__GetReturnValue(info);
            switch (@TypeOf(result)) {
                i32 => v8.v8__ReturnValue__Value__Set__Int32(&out, result),
                f64 => v8.v8__ReturnValue__Value__Set__Double(&out, result),
                void => {},
                Program.Ref => v8.v8__ReturnValue__Value__Set(&out, result),
                else => @compileError("a host function gives " ++ @typeName(@TypeOf(result))),
            }
        }
    }.callback;
}

fn thrown(p: *Program, e: anyerror) void {
    switch (e) {
        error.Passing => return,
        error.Raised => {},
        else => _ = @intFromError(p.host.broken(@errorName(e))),
    }
    const i = p.engine.isolate;
    _ = v8.v8__Isolate__ThrowException(i, v8.v8__External__New(i, p.host.raised));
}
