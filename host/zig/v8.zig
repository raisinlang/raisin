//! V8's C++ interface, as far as this host needs it, through the C functions
//! of rusty_v8's prebuilt library (build.sh gets it).
const std = @import("std");

pub const Isolate = opaque {};
pub const Value = opaque {}; // any value, object, function, string or context
pub const Info = opaque {}; // of a call of one of our functions
pub const Trace = opaque {};
pub const Frame = opaque {};
pub const Callback = *const fn (*const Info) callconv(.c) void;

// (Isolate::CreateParams; `same` checks the size)
pub const CreateParams = extern struct {
    code_event_handler: ?*anyopaque,
    code_range_size: usize,
    max_old: usize,
    max_young: usize,
    initial_old: usize,
    initial_young: usize,
    physical_memory: u64,
    stack_limit: ?*u32,
    rest: [12]usize,
};

extern fn v8__V8__GetVersion() [*:0]const u8;
extern fn v8__V8__SetFlagsFromString(p: [*]const u8, n: usize) void;
extern fn v8__Platform__NewDefaultPlatform(threads: c_int, idle: bool) *anyopaque;
extern fn v8__Platform__NewSingleThreadedDefaultPlatform(idle: bool) *anyopaque;
extern fn v8__V8__InitializePlatform(p: *anyopaque) void;
extern fn v8__V8__Initialize() void;
extern fn v8__V8__EnableWebAssemblyTrapHandler(own: bool) bool;
extern fn v8__ArrayBuffer__Allocator__NewDefaultAllocator() *anyopaque;
extern fn v8__Isolate__CreateParams__SIZEOF() usize;
extern fn v8__Isolate__CreateParams__CONSTRUCT(p: *anyopaque) void;
extern fn v8__Isolate__New(p: *anyopaque) *Isolate;

pub extern fn v8__Isolate__Enter(i: *Isolate) void;
pub extern fn v8__Isolate__ThrowException(i: *Isolate, e: *const Value) ?*const Value;
pub extern fn v8__HandleScope__CONSTRUCT(b: *[3]usize, i: *Isolate) void;
pub extern fn v8__HandleScope__DESTRUCT(b: *[3]usize) void;
pub extern fn v8__TryCatch__CONSTRUCT(b: *[6]usize, i: *Isolate) void;
pub extern fn v8__TryCatch__DESTRUCT(b: *[6]usize) void;
pub extern fn v8__TryCatch__Exception(b: *[6]usize) ?*const Value;
pub extern fn v8__TryCatch__Reset(b: *[6]usize) void;
pub extern fn v8__TryCatch__ReThrow(b: *[6]usize) ?*const Value;
pub extern fn v8__Context__New(i: *Isolate, templ: ?*const Value, global: ?*const Value, queue: ?*anyopaque) *const Value;
pub extern fn v8__Context__Enter(c: *const Value) void;
pub extern fn v8__Context__Global(c: *const Value) *const Value;
pub extern fn v8__Global__New(i: *Isolate, v: *const Value) *const Value;
pub extern fn v8__Global__Reset(v: *const Value) void;
pub extern fn v8__Undefined(i: *Isolate) *const Value;
pub extern fn v8__String__NewFromUtf8(i: *Isolate, p: [*]const u8, kind: c_int, n: c_int) ?*const Value;
pub extern fn v8__String__Utf8Length(s: *const Value, i: *Isolate) c_int;
pub extern fn v8__String__WriteUtf8_v2(s: *const Value, i: *Isolate, p: [*]u8, n: usize, flags: c_int, done: ?*usize) usize;
pub extern fn v8__Value__ToString(v: *const Value, c: *const Value) ?*const Value;
pub extern fn v8__Value__IsExternal(v: *const Value) bool;
pub extern fn v8__Value__IsObject(v: *const Value) bool;
pub extern fn v8__Value__IsFunction(v: *const Value) bool;
pub extern fn v8__Value__IsUndefined(v: *const Value) bool;
pub extern fn v8__Value__IsNull(v: *const Value) bool;
pub extern fn v8__Value__IsInt32(v: *const Value) bool;
pub extern fn v8__External__New(i: *Isolate, p: *anyopaque) *const Value;
pub extern fn v8__External__Value(v: *const Value) *anyopaque;
pub extern fn v8__Integer__New(i: *Isolate, n: i32) *const Value;
pub extern fn v8__BigInt__New(i: *Isolate, n: i64) *const Value;
pub extern fn v8__Int32__Value(v: *const Value) i32;
pub extern fn v8__Number__Value(v: *const Value) f64;
pub extern fn v8__BigInt__Int64Value(v: *const Value, lossless: *bool) i64;
pub extern fn v8__Object__New(i: *Isolate) *const Value;
pub extern fn v8__Object__Get(o: *const Value, c: *const Value, k: *const Value) ?*const Value;
pub extern fn v8__Object__Set(o: *const Value, c: *const Value, k: *const Value, v: *const Value) c_int;
pub extern fn v8__Function__New(c: *const Value, f: Callback, data: ?*const Value, n: c_int, constructor: c_int, effect: c_int) ?*const Value;
pub extern fn v8__Function__Call(f: *const Value, c: *const Value, recv: *const Value, n: c_int, args: [*]const *const Value) ?*const Value;
pub extern fn v8__Function__NewInstance(f: *const Value, c: *const Value, n: c_int, args: [*]const *const Value) ?*const Value;
pub extern fn v8__FunctionCallbackInfo__Data(i: *const Info) *const Value;
pub extern fn v8__FunctionCallbackInfo__Get(i: *const Info, n: c_int) *const Value;
pub extern fn v8__FunctionCallbackInfo__GetReturnValue(i: *const Info) usize;
pub extern fn v8__ReturnValue__Value__Set(r: *usize, v: *const Value) void;
pub extern fn v8__ReturnValue__Value__Set__Int32(r: *usize, v: i32) void;
pub extern fn v8__ReturnValue__Value__Set__Double(r: *usize, v: f64) void;
pub extern fn v8__WasmModuleObject__Compile(i: *Isolate, p: [*]const u8, n: usize) ?*const Value;
pub extern fn v8__WasmMemoryObject__Buffer(m: *const Value) *const Value;
pub extern fn v8__ArrayBuffer__Data(b: *const Value) [*]u8;
pub extern fn v8__ArrayBuffer__ByteLength(b: *const Value) usize;
pub extern fn v8__StackTrace__CurrentStackTrace(i: *Isolate, limit: c_int) *const Trace;
pub extern fn v8__StackTrace__GetFrameCount(t: *const Trace) c_int;
pub extern fn v8__StackTrace__GetFrame(t: *const Trace, i: *Isolate, n: u32) *const Frame;
pub extern fn v8__StackFrame__IsWasm(f: *const Frame) bool;
pub extern fn v8__StackFrame__GetScriptId(f: *const Frame) c_int;
pub extern fn v8__StackFrame__GetScriptNameOrSourceURL(f: *const Frame) ?*const Value;
pub extern fn v8__StackFrame__GetColumn(f: *const Frame) c_int;
pub extern fn v8__RegExp__New(c: *const Value, pattern: *const Value, flags: c_int) ?*const Value;
pub extern fn v8__RegExp__Exec(r: *const Value, c: *const Value, s: *const Value) ?*const Value;
pub extern fn v8__ScriptOrigin__CONSTRUCT(b: *[16]usize, name: *const Value, line: c_int, col: c_int, shared: bool, id: c_int, map: ?*const Value, is_opaque: bool, wasm: bool, module: bool, options: ?*const Value) void;
pub extern fn v8__Script__Compile(c: *const Value, s: *const Value, origin: *const [16]usize) ?*const Value;
pub extern fn v8__Script__Run(s: *const Value, c: *const Value) ?*const Value;
pub extern fn v8__Isolate__LowMemoryNotification(i: *Isolate) void;
pub extern fn v8__Isolate__GetHeapStatistics(i: *Isolate, s: *[16]usize) void;

/// Once, before anything else.
pub fn start(comptime stack: usize, own: []const u8) void {
    // (an isolate's own limit isn't all: calls from WebAssembly of functions
    // that are given to it go by this one, in kB)
    const flags = std.fmt.comptimePrint("--stack-size={d}", .{stack >> 10});
    v8__V8__SetFlagsFromString(flags, flags.len);
    v8__V8__SetFlagsFromString(own.ptr, own.len);
    // (V8's own options, for tests and for finding out why)
    if (@import("files.zig").env("RAISIN_V8")) |f| v8__V8__SetFlagsFromString(f.ptr, f.len);
    v8__V8__InitializePlatform(if (own.len > 0) v8__Platform__NewSingleThreadedDefaultPlatform(false) else v8__Platform__NewDefaultPlatform(0, false));
    v8__V8__Initialize();
    // (null references and memory's bounds are checked by the processor)
    _ = v8__V8__EnableWebAssemblyTrapHandler(true);
}

/// An isolate for the thread that calls this, whose stack ends at stack_limit.
pub fn newIsolate(stack_limit: usize, heap: usize) *Isolate {
    if (v8__Isolate__CreateParams__SIZEOF() > @sizeOf(CreateParams)) @panic("another V8 than this was written for");
    var p: CreateParams = undefined;
    v8__Isolate__CreateParams__CONSTRUCT(&p);
    p.stack_limit = @ptrFromInt(stack_limit);
    p.max_old = heap;
    // (what follows the constraints: snapshot, three callbacks, the allocator)
    const words: [*]?*anyopaque = @ptrCast(@alignCast(&p.rest));
    words[4] = v8__ArrayBuffer__Allocator__NewDefaultAllocator();
    return v8__Isolate__New(&p);
}

// What of V8's library is written in Rust (dates that programs don't use),
// or calls back a host written in Rust.
fn missing() callconv(.c) noreturn {
    @panic("a part of V8 that this program doesn't have");
}
comptime {
    @setEvalBranchQuota(100000);
    var names = std.mem.tokenizeScalar(u8, @embedFile("v8/missing.txt"), '\n');
    while (names.next()) |n| @export(&missing, .{ .name = n });
}
