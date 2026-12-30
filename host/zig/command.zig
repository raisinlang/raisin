//! The command line. That of a native program (native_main.zig) is this too,
//! without what compiles.
//!
//!   raisin <file.wasm> [export [int args...]] [-- program args...]
//!   raisin [options] <file.ray> [export [int args...]] [-- program args...]
//!
//! A .ray program is compiled first, but only if needed, the way Python
//! reuses __pycache__/*.pyc: see tools.zig (the Wasm is cached in
//! __wasmcache__/ next to the source). A compile error is printed as
//! "file:line:col: msg", with exit status 1. Options, before the file:
//!   --globalreassign, --recursion, --test, --descriptor_set=FILE,
//!   --starlarkcompat
//!                   the compiler's (compiler/main.ray)
//!   --compiler=FILE.wasm
//!                   compile with this compiler (e.g. out/stage2.wasm);
//!                   default: compiler/main.ray, itself compiled when needed
//!   --whole         compile it as one module, as what runs with a journal, is
//!                   served or tests (--test) always is. Otherwise it is
//!                   compiled against raisin's runtime and prelude, which are
//!                   compiled once for all programs (compiler/link.ray): in a
//!                   fraction of the time, but what computes much can run
//!                   up to a quarter slower
//!   --compile       only compile (if needed), don't run: as python -m py_compile
//!   --forms=DIR     type-check it with the forms of DIR's templates (as
//!                   `raisin serve` serves it: typecheck.zig's --forms)
//!
//! A .ray program with reactive variables is type checked first
//! (typecheck/, as `raisin check` does), and not run if it has type
//! errors (exit status 1); a check that passed is cached.
//! There is no way around it (as there is none around contagious None):
//! the run time relies on what the checker proves (a reactive variable's
//! value is data, no function in it; definitions don't mutate reactive
//! values) and doesn't check it again. (A .wasm file is run as it is: one
//! compiled from a program with type errors, by `--compile` or the
//! compiler itself, is unchecked, and what it does then is the run time's
//! backstops: freezing, the snapshot's own check.)
//!   --journal=FILE  (also for .wasm files) a program with reactive variables
//!                   appends each line of standard input to FILE before
//!                   applying it, and on start replays FILE's lines first,
//!                   so a restarted program gets back its state
//!                   (journal.zig). A line `.snapshot` of standard
//!                   input (not passed on to the program) records the
//!                   program's state in FILE.snapshot, in the background,
//!                   and the journal goes on from there: a restart restores
//!                   the snapshot, then replays the lines after it
//!
//!   --savestate[=SECONDS]
//!                   with --journal, saves the program's state in
//!                   FILE.state now and then, in the background, so that a
//!                   restart needn't replay the whole journal; the journal
//!                   keeps every line (journal/states.ray).
//!                   `raisin serve` gives it
//!
//!   --releases      with --journal, keeps in FILE.releases what going back to
//!                   the program's last release needs
//!                   (release/). `raisin serve` gives it
//!   --release_with=FILE
//!                   (any number of times) with --releases, FILE is part of
//!                   the release, as the program is: a server's template
//!
//!   --copy          with --journal, this is one of several copies of the
//!                   program that are given the same lines
//!                   (copies.zig): a file that can't be written
//!                   here isn't told to the program, which would have a line
//!                   that the others' haven't. Without it, the journal of
//!                   such a copy (it has FILE.copies) isn't touched
//!
//!   --publishes=NAME[:FIELD]
//!                   (any number of times) with --releases, the members of the
//!                   variable NAME are sent to other systems (`.sent`); FIELD
//!                   tells them apart, if not id
//!   --release_site=JSON
//!                   with --releases, what `raisin serve` serves the release
//!                   from: {program, templates, descriptor}
//!   --rollback[=check|=accept:LIST]
//!                   with --journal alone (no program): go back to the release
//!                   before the current one (release/back.ray). check: only say
//!                   what it would do; accept:LIST: though the check fails with
//!                   that list of problems. Exit status 1 if the check fails
//!   --backup=DIR    with --journal alone: back up the journal, and what is
//!                   beside it, to DIR, while the program runs or not
//!                   (journal/backup.ray). --backup=check:DIR (no journal): is the
//!                   backup there whole, and does the program come to its saved
//!                   state again?
//!   --restore=DIR   with --journal alone: make the journal, which isn't there,
//!                   from the backup in DIR; with --until=TIME or
//!                   --until=NUMBER, only its events before that time, or its
//!                   first so many
//!   --live          with --rollback, though the program runs: what runs it
//!                   (`raisin serve`) pauses and stops it when asked to, by
//!                   a line on file descriptor 3 (`pause`, `stop`), and says
//!                   when that is done by a line on standard input
//!   --of=N          with --rollback: the release that is to go
//!   --note          only says which release runs, and which one it could go back to
//!   --into=FILE     with --live, for one of several copies: FILE, which `stop`
//!                   makes a copy of the journal, is rolled back instead, and
//!                   the program isn't stopped (copies.zig)
//!   --upgrade --live  with --journal --releases and a program: don't run it, but
//!                   have what runs the journal's program (asked as with
//!                   --rollback) go on with this one, once it has caught up
//!                   (release/upgrade.ray)
//!   --upgrade=check --live  ... or only say whether it could, and how
//!   --mode=play|releasable|safe
//!                   what a program that isn't the one that was released last
//!                   has to meet (EXTENSIONS.md, "Checking a release";
//!                   release/). releasable, the default: it can go on from the
//!                   state of the last release (of the journal, with
//!                   --releases, else of PROGRAM.release beside it:
//!                   release/file.ray). safe: also, it does the same as that with
//!                   all events that it could have been given. play: nothing; it
//!                   is given all events again, on a copy of the journal if that
//!                   is a real one (journal/copy.ray), which --fresh makes anew
//!   --replay        with --releases: have the program given work out all events
//!                   again, instead of going on from the state
//!   --play_on       with --journal and --mode=play: don't run, but print where
//!                   it would play, {path, copy}, a JSON object
//!   --release       after a rollback, run the program given, though it is the
//!                   release that was rolled back
//!   --resume        with --journal --releases and no program: run the current
//!                   release as it is recorded
//!   --which         with --journal --releases: don't run, but print, if the
//!                   current release, after a rollback, would be run in place
//!                   of the program given, what it is served from (a JSON
//!                   object: journal/recording.ray's site_files)
//!
//! A line `.echo TEXT` of standard input isn't passed on to the program
//! either (nor journaled): TEXT is printed on standard output when the
//! program asks for its next line, after the output of the lines before
//! it.
//!
//! A line `.ask orders_of(who = "ann", least = 5)` asks the program's
//! component orders_of (EXTENSIONS.md, "Asking a component"): its answer is printed on standard
//! output, `%orders_of = [...]`, or `%orders_of !` if it fails (why: on
//! standard error). It changes nothing, and isn't journaled. With ` as
//! "ann"` (or ` as None`) after it, the component sees only the members that a
//! page shows that user: those with a field owner, or user, only if it is
//! theirs.
//!
//! A line `.changes a,b` has --changes, below, go on with those variables only,
//! or `.changes` with all, after their values. It isn't journaled either.
//!
//!   --changes       (also for .wasm files) a program with reactive variables
//!                   says on standard output what each update changed, a
//!                   line each (`%x = 5`, `%order + struct(...)`, `%order -
//!                   3`; first, every variable's value);
//!                   the program's own lines that start with "%" get
//!                   another "%" in front, so a reader can tell them apart
//!   --changes=live  the same, but nothing of the journal's replay: every
//!                   variable's value after it, then each update's changes
//!   --changes_of=a,b   ... of those variables only (*_error: every relation
//!                   of errors)
//!
//! The export defaults to "main". Int args are passed to the export. Arguments after "--" are what the
//! program sees as `argv`. Exit status: 0 ok, 1 Starlark error, 3 internal
//! error (Wasm trap).
//!
//! The module runs in a thread with a stack of 512 MB: starlark-go
//! allows 100,000 nested calls (then "Starlark stack overflow", which the
//! compiled code checks itself), far more than the main thread's stack holds.
//!
//! Programs with reactive variables read standard input line by line. The other
//! commands (repl, check, build, serve) are repl.zig, typecheck.zig, native.zig and
//! serve.zig.
const std = @import("std");
const files = @import("files.zig");
const host = @import("host.zig");
const engine = @import("engine.zig").own;
const native = @import("engine.zig").native;
const abouts = @import("about.zig");
const plain = @import("plain.zig");
const journals = @import("journal.zig");
const apart = @import("apart.zig");
pub const Keepers = @import("system.zig").Keepers;
const sourcesOf = @import("tools.zig").sourcesOf;
const Tools = @import("engine.zig").Tools;
const Site = @import("site.zig").Site;

const Allocator = std.mem.Allocator;
const Value = std.json.Value;

const USAGE = if (native)
    \\usage: PROGRAM [--changes[=live] [--changes_of=NAMES]] [--mode=play|releasable|safe]
    \\               [--journal=FILE [--savestate[=SECONDS]] [--fresh] [--releases [--release_with=FILE]... [--replay]]]
    \\               [--] [the program's arguments...]
    \\       PROGRAM --journal=FILE --rollback[=check|accept:LIST]
    \\       PROGRAM --journal=FILE --backup=DIR
    \\       PROGRAM --backup=check:DIR
    \\       PROGRAM --journal=FILE --restore=DIR [--until="YYYY-MM-DD HH:MM"|--until=N]
    \\
else
    \\usage: raisin <file.wasm, or a native program> [export [args...]] [-- program args...]
    \\       raisin [--globalreassign] [--recursion] [--test] [--descriptor_set=FILE] [--starlarkcompat]
    \\              [--compiler=FILE.wasm] [--whole] [--compile] [--forms=DIR] [--mode=play|releasable|safe]
    \\              [--journal=FILE [--savestate[=SECONDS]] [--fresh] [--releases [--release_with=FILE]... [--replay]]]
    \\              [--changes[=live] [--changes_of=NAMES]] <file.ray> [export [args...]] [-- program args...]
    \\       raisin --journal=FILE --rollback[=check|accept:LIST]
    \\       raisin --journal=FILE --backup=DIR
    \\       raisin --backup=check:DIR
    \\       raisin --journal=FILE --restore=DIR [--until="YYYY-MM-DD HH:MM"|--until=N]
    \\       raisin repl [--check|--checkdefs|--nocheck] [--globalreassign] [--recursion] [--starlarkcompat] [--descriptor_set=FILE]
    \\       raisin check [--print] [--types-too] [--starlarkcompat] [--host=serve] [--descriptor_set=FILE] [--forms=DIR]
    \\              [--mode=releasable|safe] [--write_release] <file.ray>...
    \\       raisin build [--globalreassign] [--recursion] [--descriptor_set=FILE] [--starlarkcompat] [--mode=play|releasable|safe] <file.ray> [-o PROGRAM]
    \\       raisin build --serve [--templates=DIR] [--globalreassign] [--recursion] [--descriptor_set=FILE] [--starlarkcompat] [--mode=play|releasable|safe] <file.ray> [-o PROGRAM]
    \\
;

const starts = std.mem.startsWith;
const ends = std.mem.endsWith;
const eql = std.mem.eql;
const after = plain.after;

fn say(a: Allocator, comptime f: []const u8, args: anytype) !void {
    files.put(2, try std.fmt.allocPrint(a, f, args));
}

const Options = struct {
    flags: std.ArrayList([]const u8) = .empty, // the compiler's options
    compiler: ?[]const u8 = null,
    compile_only: bool = false,
    whole: bool = false, // as one module, not against a base (tools.zig's compileBased)
    native: bool = false, // raisin build
    output: []const u8 = "",
    site_: ?Site = null, // that program's, if it is a server
    forms: ?[]const u8 = null,
    mode: []const u8 = "releasable",
    journal: ?[]const u8 = null,
    save: ?u64 = null, // saved states, once the program worked for so many seconds
    fresh: bool = false,
    play_on: bool = false, // only say where
    releases: bool = false,
    release_with: std.ArrayList([]const u8) = .empty,
    publishes: std.ArrayList([]const u8) = .empty,
    site: Value = .null,
    copy: bool = false,
    replay: bool = false,
    anew: bool = false,
    @"resume": bool = false,
    which: bool = false,
    finish: bool = false,
    rollback: ?[]const u8 = null, // "", check or accept:LIST
    upgrade: enum { no, yes, check, key } = .no,
    expect: ?struct { key: []const u8, leads: []const u8, asked: []const u8 } = null,
    live: bool = false,
    into: ?[]const u8 = null,
    of: u32 = 0,
    note: bool = false,
    backup: ?[]const u8 = null,
    restore: ?[]const u8 = null,
    until: ?[]const u8 = null,
    run: plain.Options = .{},

    // false: that isn't one of them
    fn take(o: *Options, a: Allocator, x: []const u8) !bool {
        if (native and compiles(x)) return false;
        for ([_][]const u8{ "--globalreassign", "--recursion", "--test", "--starlarkcompat" }) |f| if (eql(u8, x, f)) return o.flag(a, x);
        if (starts(u8, x, "--descriptor_set=")) return o.flag(a, x);
        if (after(x, "--compiler=")) |v| {
            o.compiler = v;
        } else if (eql(u8, x, "--compile")) {
            o.compile_only = true;
        } else if (eql(u8, x, "--whole")) {
            o.whole = true;
        } else if (after(x, "--forms=")) |v| {
            o.forms = v;
        } else if (after(x, "--mode=")) |v| {
            o.mode = v;
            if (!eql(u8, v, "play") and !eql(u8, v, "releasable") and !eql(u8, v, "safe")) return false;
        } else if (after(x, "--journal=")) |v| {
            o.journal = v;
        } else if (eql(u8, x, "--savestate")) {
            o.save = journals.SAVE_SECONDS;
        } else if (after(x, "--savestate=")) |v| {
            o.save = std.fmt.parseInt(u64, v, 10) catch return false;
        } else if (eql(u8, x, "--fresh")) {
            o.fresh = true;
        } else if (after(x, "--release_with=")) |v| {
            try o.release_with.append(a, v);
        } else if (after(x, "--publishes=")) |v| {
            try o.publishes.append(a, v);
        } else if (after(x, "--release_site=")) |v| {
            o.site = std.json.parseFromSliceLeaky(Value, a, v, .{}) catch return false;
        } else if (after(x, "--expect=")) |v| {
            o.expect = std.json.parseFromSliceLeaky(@typeInfo(@FieldType(Options, "expect")).optional.child, a, v, .{ .ignore_unknown_fields = true }) catch return false;
        } else if (eql(u8, x, "--rollback")) {
            o.rollback = "";
        } else if (after(x, "--rollback=")) |v| {
            if (!eql(u8, v, "check")) for (after(v, "accept:") orelse return false) |c| if (!std.ascii.isHex(c)) return false;
            o.rollback = v;
        } else if (eql(u8, x, "--upgrade")) {
            o.upgrade = .yes;
        } else if (after(x, "--upgrade=")) |v| {
            o.upgrade = if (eql(u8, v, "check")) .check else if (eql(u8, v, "key")) .key else return false;
        } else if (after(x, "--of=")) |v| {
            o.of = std.fmt.parseInt(u32, v, 10) catch return false;
        } else if (after(x, "--into=")) |v| {
            o.into = v;
        } else if (after(x, "--backup=")) |v| {
            o.backup = v;
        } else if (after(x, "--restore=")) |v| {
            o.restore = v;
        } else if (starts(u8, x, "--until=")) {
            o.until = x["--until=".len..];
        } else inline for (.{ .{ "--releases", "releases" }, .{ "--copy", "copy" }, .{ "--replay", "replay" }, .{ "--release", "anew" }, .{ "--resume", "resume" }, .{ "--which", "which" }, .{ "--finish", "finish" }, .{ "--live", "live" }, .{ "--note", "note" }, .{ "--play_on", "play_on" } }) |f| {
            if (eql(u8, x, f[0])) {
                @field(o, f[1]) = true;
                break;
            }
        } else return o.run.take(x);
        return true;
    }

    // Does it say how a program is compiled?
    fn compiles(x: []const u8) bool {
        for ([_][]const u8{ "--globalreassign", "--recursion", "--test", "--starlarkcompat", "--compile", "--whole" }) |f| if (eql(u8, x, f)) return true;
        for ([_][]const u8{ "--descriptor_set=", "--compiler=", "--forms=" }) |f| if (starts(u8, x, f)) return true;
        return false;
    }

    fn flag(o: *Options, a: Allocator, x: []const u8) !bool {
        for (o.flags.items) |f| if (eql(u8, f, x)) return true;
        try o.flags.append(a, x);
        return true;
    }
};

/// The exit status.
pub fn run(args: []const [:0]const u8) !i32 {
    var arena: std.heap.ArenaAllocator = .init(std.heap.c_allocator);
    const a = arena.allocator();
    if (native) {
        var shared = Shared{ .tools = .{ .a = a } };
        return runIn(a, &shared, args);
    }
    if (args.len > 0 and eql(u8, args[0], "build")) return build(a, args[1..]);
    if (args.len > 0 and eql(u8, args[0], "repl") or args.len == 0 and std.c.isatty(0) != 0) return @import("repl.zig").run(a, args[@min(args.len, 1)..]);
    if (args.len > 0 and eql(u8, args[0], "check")) return @import("typecheck.zig").run(a, args[1..]);
    if (args.len > 0 and eql(u8, args[0], "serve")) return @import("serve.zig").run(a, args[1..]);
    if (args.len > 0 and eql(u8, args[0], @import("question.zig").ASK)) return @import("question.zig").run(a);
    if (!native and args.len == 2 and eql(u8, args[0], @import("called.zig").CALL)) return @import("called.zig").run(a, args[1]);
    var shared = Shared{ .tools = .{ .a = a, .root = "", .engine = engine.Engine.init() } };
    return runIn(a, &shared, args);
}

fn runIn(a: Allocator, shared: *Shared, args: []const [:0]const u8) !i32 {
    var c = Command{ .a = a, .shared = shared };
    return c.run(args) catch |e| {
        if (e != error.Failed) return e;
        files.put(2, c.why);
        return 1;
    };
}

/// Raisin's own programs, for commands that one process runs one after another.
pub const Shared = struct {
    tools: Tools,
    keepers: ?*Keepers = null,
    among: bool = false, // is this one of several copies of a server?

    pub fn init(a: Allocator) !Shared {
        if (native) return .{ .tools = .{ .a = a } };
        return .{ .tools = .{ .a = a, .root = try root(a), .engine = engine.Engine.init() } };
    }
};

/// Another program in the same thread, which is given what one that is called says as values, not text.
pub const Reader = if (native) struct {} else struct { module: *engine.Module, values: *engine.Program.Values };

/// A program that is kept, and called for the lines that it is given (serve.zig).
pub const Called = struct {
    program: *engine.Program,
    plain: *plain.Plain,
    journal: ?*journals.Journal,
    io: plain.Plain.Called = .{},
};

pub const Command = struct {
    a: Allocator,
    o: Options = .{},
    args: std.ArrayList([]const u8) = .empty, // the program's
    shared: *Shared,
    called: ?*?*Called = null, // for a program that is to be called: where it goes, if it goes on
    reader: ?Reader = null, // of that program's values
    other: ?*?[]const u8 = null, // a native one's: the program of another release, if that is the one to run (--which)
    out: ?*std.ArrayList(u8) = null, // what it says, in place of standard output
    why: []const u8 = "", // of error.Failed: all that is to be said

    fn answer(c: *Command, text: []const u8) !void {
        if (c.out) |o| try o.appendSlice(c.a, text) else print(text);
    }

    // How it ends, when it can't go on.
    fn failed(c: *Command, comptime f: []const u8, args: anytype) error{ Failed, OutOfMemory } {
        c.why = try std.fmt.allocPrint(c.a, "raisin: " ++ f ++ "\n", args);
        return error.Failed;
    }

    fn wrong(c: *Command, comptime f: []const u8, args: anytype) !i32 {
        try say(c.a, "raisin: " ++ f ++ "\n{s}", args ++ .{USAGE});
        return 2;
    }

    fn own(c: *Command) !*Keepers {
        if (c.shared.keepers) |k| return k;
        c.shared.keepers = Keepers.start(&c.shared.tools) catch |e| {
            c.why = c.shared.tools.why;
            return e;
        };
        return c.shared.keepers.?;
    }

    // Why the last question to them failed.
    fn reason(c: *Command, e: anyerror) []const u8 {
        return if (e == error.Failed) (c.shared.keepers orelse return std.mem.trimEnd(u8, c.why, "\n")).why else files.why(e);
    }

    fn ask(c: *Command, comptime T: type, name: []const u8, args: anytype) !T {
        const k = try c.own();
        return k.ask(T, c.a, name, args) catch |e| c.failed("{s}", .{c.reason(e)});
    }

    fn askRelease(c: *Command, comptime T: type, name: []const u8, args: anytype) !T {
        const k = try c.own();
        return k.askRelease(T, c.a, journals.warn, name, args) catch |e| c.failed("{s}", .{c.reason(e)});
    }

    /// The exit status. error.Failed: why.
    pub fn run(c: *Command, args: []const [:0]const u8) !i32 {
        const a = c.a;
        const o = &c.o;
        const dash = for (args, 0..) |x, i| {
            if (eql(u8, x, "--")) break i;
        } else args.len;
        if (dash < args.len) for (args[dash + 1 ..]) |x| try c.args.append(a, x);
        const before = args[0..dash];
        var i: usize = 0;
        while (i < before.len and starts(u8, before[i], "--")) : (i += 1) {
            if (!try o.take(a, before[i])) if (native) break else return c.wrong("unknown option {s}", .{before[i]});
        }
        // (a native program is the file, and what isn't an option is its own)
        const about = if (native) try abouts.ofSelf(a) else null;
        const does = o.rollback != null or o.backup != null or o.restore != null or o.until != null or o.finish or o.play_on or o.note; // (it isn't run)
        if (native) {
            const own_args = c.args.items;
            c.args = .empty;
            for (before[i..]) |x| try c.args.append(a, x);
            // (after the first of them, "--" is one too)
            if (i < before.len and dash < args.len) try c.args.append(a, "--");
            try c.args.appendSlice(a, own_args);
        }
        const rest: []const [:0]const u8 = if (native) &.{} else before[i..];
        const file: ?[]const u8 = if (!native) (if (rest.len > 0) rest[0] else null) else if (does) null else if (about) |x| x.file else "the program";
        // (plain Starlark's .star too, e.g. starlark-go's own test files)
        const star = if (file) |f| ends(u8, f, ".ray") or ends(u8, f, ".star") else false;
        const backs_up = o.backup != null or o.restore != null or o.until != null;
        if (!native and (star or o.journal != null or backs_up)) c.shared.tools.root = try root(a);
        if (native and o.journal != null and engine.module("journal") == null) {
            files.put(2, "raisin: --journal is for programs with reactive variables, and this has none\n");
            return 2;
        }
        if (backs_up) return c.backUp(file != null);
        if (o.journal) |path| {
            if (!o.copy and !c.shared.among and files.exists(try std.fmt.allocPrint(a, "{s}.copies", .{path})))
                return c.failed("{s} is that of one of several copies of a server (raisin serve --join): a line more here would make it differ from the others'. To go on with this one alone, stop them all and remove {s}.copies", .{ path, path });
            const k = try c.own();
            journals.finish(k.journal, a, path) catch |x| return c.failed("can't use {s}: {s}", .{ path, if (x == error.Failed) k.journal.why else files.why(x) });
        }
        if (o.finish) return 0;
        if (o.note) {
            try c.answer(try std.fmt.allocPrint(a, "{f}\n", .{std.json.fmt(try c.askRelease(Value, "release_note", .{o.journal orelse return c.wrong("--note needs a journal (--journal=FILE)", .{})}), .{})}));
            return 0;
        }
        if (o.rollback) |how| {
            const path = o.journal orelse return c.wrong("--rollback needs a journal (--journal=FILE), and no program", .{});
            if (file != null) return c.wrong("--rollback needs a journal (--journal=FILE), and no program", .{});
            const k = try c.own();
            if (o.live) k.disk.server = askServer;
            const fine = k.askRelease(bool, a, print, "roll_back", .{ path, how, o.live, o.into, o.of }) catch |e| return c.failed("can't roll back {s}: {s}", .{ path, c.reason(e) });
            return if (fine) 0 else 1;
        }
        const plays = eql(u8, o.mode, "play");
        if ((o.fresh or o.play_on) and !(o.journal != null and plays)) return c.wrong("--fresh is for --mode=play on a journal (--journal=FILE)", .{});
        if (o.journal != null and plays and o.upgrade == .no) {
            const path = o.journal.?;
            const k = try c.own();
            const on = k.ask(struct { path: []const u8, copy: bool, said: []const u8 }, a, "play_on", .{ path, o.fresh }) catch |e| return c.failed("can't play on {s}: {s}", .{ path, c.reason(e) });
            files.put(2, on.said);
            if (o.play_on) {
                try c.answer(try std.fmt.allocPrint(a, "{f}\n", .{std.json.fmt(.{ .path = on.path, .copy = on.copy }, .{})}));
                return 0;
            }
            o.journal = on.path;
        }
        const recording = o.journal != null and o.releases;
        if (o.upgrade != .no and (!recording or !o.live or o.@"resume")) {
            files.put(2, "raisin: --upgrade is for bin/raisin serve --upgrade, whose server it asks\n");
            return 2;
        }
        if (o.@"resume" and (!recording or !native and file != null)) return c.wrong("--resume needs --journal=FILE and --releases, and no program", .{});
        if (file == null and !o.@"resume") {
            files.put(2, USAGE);
            return 2;
        }
        if (file != null and !star and (o.flags.items.len > 0 or o.compiler != null or o.compile_only or o.forms != null))
            return c.wrong("options are for .ray (or .star) files", .{});
        const name: []const u8 = if (rest.len > 1) rest[1] else "main";
        var ints: std.ArrayList(i64) = .empty;
        for (rest[@min(2, rest.len)..]) |x| try ints.append(a, std.fmt.parseInt(i64, x, 10) catch {
            try say(a, "raisin: {s} isn't a whole number, for {s}\n", .{ x, name });
            return 2;
        });
        // (part of the program from here on)
        if (o.run.keys) |k| try c.args.append(a, try std.fmt.allocPrint(a, "{s}{s}", .{ apart.KEYS, k }));
        o.run.keys = null;

        // ---- what is run
        var current: Value = .null; // the journal's release
        if (recording) {
            const path = o.journal.?;
            if (!plays) _ = try c.ask(Value, "refuse_played", .{path});
            const rel, const said = try c.ask(struct { Value, []const u8 }, "release", .{path});
            if (said.len > 0) journals.warn(said);
            current = rel;
            if (!plays and rel == .null) for (o.flags.items) |f| if (eql(u8, f, "--recursion"))
                return c.failed("{s}", .{try c.askRelease([]const u8, "why_recursive", .{})});
            if (o.@"resume" and rel == .null) return c.failed("{s}.releases has no release to run", .{path});
        }
        var bytes: []const u8 = "";
        var base: ?*engine.Module = null;
        var sources: Value = .null;
        var of: ?abouts.About = about; // a native program's
        if (native) {
            if (o.journal != null and (recording or o.save != null)) bytes = try files.read(a, "/proc/self/exe");
        } else if (star) {
            // (what has a journal or is served is one module, as is what tests)
            if (o.journal != null or c.called != null or c.other != null) o.whole = true;
            for (o.flags.items) |f| if (eql(u8, f, "--test")) {
                o.whole = true;
            };
            const r = compile(a, &c.shared.tools, file.?, o, &base) catch |x| {
                c.why = c.shared.tools.why;
                return x;
            };
            bytes = switch (r) {
                .bytes => |b| b,
                .status => |s| return s,
            };
            const options = try c.shared.tools.checkOptions(o.flags.items, o.forms);
            if (recording) {
                sources = try c.ask(Value, "read_sources", .{ file.?, options, try sourcesOf(a, bytes) });
            }
            // (a journal's last release says more than the file; and without one
            // there is no state to drop, so what the check warns of isn't said)
            const known = current == .object and (current.object.get("sources") orelse .null) != .null;
            if (!plays and !o.replay and !known and try mayBeReleased(a, file.?)) {
                const said = try c.askRelease(struct { errors: ?[]const u8 }, "check_release", .{ file.?, options, o.mode, o.publishes.items });
                if (said.errors) |x| {
                    files.put(2, x);
                    return 1;
                }
            }
        } else if (file) |f| {
            bytes = files.read(a, f) catch |x| return c.failed("{s}, open '{s}'", .{ files.why(x), f });
            if (abouts.isNative(bytes)) of = try abouts.of(a, bytes) orelse return c.failed("{s} isn't a native program that has a journal (raisin build)", .{f});
        }
        if (recording) if (of) |x| {
            const key = try (try c.own()).disk.keep(x.definitions);
            sources = try std.json.parseFromSliceLeaky(Value, a, try std.fmt.allocPrint(a, "{f}", .{std.json.fmt(.{
                .file = x.file,
                .options = [0][]const u8{},
                .files = [_][2][]const u8{.{ x.file, key }},
                .definitions = key,
            }, .{})}), .{});
            if (!plays and current == .null and x.recursion) return c.failed("{s}", .{try c.askRelease([]const u8, "why_recursive", .{})});
        };
        var args_: []const []const u8 = c.args.items;
        var releases: ?journals.Releases = null;
        var recorded: ?*apart.Recorded = null; // the current release, if it is run as it was
        if (recording) {
            const path = o.journal.?;
            const k = try c.own();
            var kind: ?journals.Kind = null;
            if (!o.@"resume") kind = .{
                .path = path,
                .file = file.?,
                .program = try journals.keyOf(a, bytes, args_),
                .bytes = try k.disk.keep(bytes),
                .args = args_,
                .files = o.release_with.items,
                .publishes = o.publishes.items,
                .site = o.site,
                .sources = sources,
                .mode = o.mode,
                .replay = o.replay or plays,
                .anew = o.anew,
                .recursion = if (of) |x| x.recursion else for (o.flags.items) |f| {
                    if (eql(u8, f, "--recursion")) break true;
                } else false,
                .native = of != null,
                .definitions = if (of) |x| x.definitions else null,
            };
            if (current != .null and o.upgrade == .no) {
                const as_it_was, const said = try c.ask(struct { bool, []const u8 }, "as_it_ran", .{ kind, current, o.copy, o.anew, o.@"resume" });
                if (said.len > 0) journals.warn(said);
                if (as_it_was) {
                    const dir = try journals.dirOf(a, path, current);
                    const is_native = current.object.get("native") != null;
                    const program = try std.fmt.allocPrint(a, "{s}/{s}", .{ dir, if (is_native) "program" else "program.wasm" });
                    recorded = try journals.recorded(a, dir, current);
                    const own_bytes = bytes;
                    bytes = files.read(a, program) catch |x| return c.failed("{s}, open '{s}'", .{ files.why(x), program });
                    if (native and !is_native) return c.failed("release {d} is to be run, whose program runs in V8, which a native program hasn't: start it with `bin/raisin --journal={s} --releases --resume`", .{ current.object.get("number").?.integer, path });
                    if (is_native and !(native and eql(u8, bytes, own_bytes))) {
                        if (o.which) {
                            if (c.other) |to| to.* = bytes;
                            return 0;
                        }
                        try c.sayRolledBack(current);
                        return c.become(bytes, before[0..i], "--resume");
                    }
                    args_ = (try std.json.parseFromValueLeaky(struct { args: []const []const u8 }, a, current, .{ .ignore_unknown_fields = true })).args;
                    kind = null;
                }
            }
            if (o.which) {
                if (recorded != null) try c.answer(if ((current.object.get("site") orelse .null) == .null) "{}\n" else try std.fmt.allocPrint(a, "{f}\n", .{std.json.fmt(try c.ask(Value, "site_files", .{ path, current }), .{})}));
                return 0;
            }
            if (recorded != null and !(native and o.@"resume")) try c.sayRolledBack(current);
            if (try c.goesOver(kind, current)) |status| return status;
            releases = .{ .kind = kind };
        } else if (o.which) return 0;

        if (!native and of != null) {
            if (c.other) |to| { // (serve.zig's over)
                to.* = bytes;
                return 0;
            }
            return c.become(bytes, before[0..i], null);
        }
        var why: []const u8 = "";
        const module = if (native) engine.module("main").? else c.shared.tools.engine.load(bytes, &why) catch return c.failed("{s}", .{why});
        if (!native) if (base) |b| try module.against(b);
        o.run.keys = null;
        const its = try apart.ownArgs(a, args_, &o.run.keys);
        if (c.called) |to| {
            to.* = try c.call(module, its, bytes, args_, recorded, releases);
            return if (to.* == null) 1 else 0;
        }
        var p = plain.Plain{ .a = std.heap.c_allocator, .options = o.run };
        const j = if (o.journal != null) try c.keep(bytes, args_, recorded, if (releases) |*x| x else null) else null;
        if (j) |x| p.journal = &x.link;
        const status = try engine.Program.run(module, &p.client, its, name, ints.items);
        if (j) |x| x.close() catch |e| {
            try say(a, "raisin: journal {s}\n", .{if (e == error.Failed) x.r.why else files.why(e)});
            return 3;
        };
        return status;
    }

    // The program's journal, for it to go on from and add to.
    fn keep(c: *Command, bytes: []const u8, args: []const []const u8, recorded: ?*apart.Recorded, releases: ?*journals.Releases) !*journals.Journal {
        var r = try journals.Run.init(c.a, c.o.journal.?, if (native) "" else c.shared.tools.root, bytes, args);
        r.recorded = recorded;
        return journals.Journal.init(c.shared.keepers.?, r, releases, c.o.save);
    }

    // The program as far as it goes without a line of input; null: it has ended.
    fn call(c: *Command, module: *engine.Module, its: []const []const u8, bytes: []const u8, args: []const []const u8, recorded: ?*apart.Recorded, releases: ?journals.Releases) !?*Called {
        const x = try c.a.create(Called);
        const p = try c.a.create(plain.Plain);
        x.* = .{ .program = undefined, .plain = p, .journal = null };
        p.* = .{ .a = std.heap.c_allocator, .options = c.o.run, .called = &x.io };
        p.client.keeps = .input;
        if (c.o.journal != null) {
            const to = if (releases) |y| blk: {
                const to = try c.a.create(journals.Releases);
                to.* = y;
                break :blk to;
            } else null;
            x.journal = try c.keep(bytes, args, recorded, to);
            x.journal.?.late = true;
            p.journal = &x.journal.?.link;
        }
        var status: i32 = 0;
        const gives = if (native) false else if (c.reader) |y| engine.Program.Values.shared(module, y.module) else false;
        x.program = try (if (native) engine.Program.open(module, &p.client, its, &status) else engine.Program.openWith(module, &p.client, its, .{ .gives = if (gives) c.reader.?.values else null }, &status)) orelse {
            files.put(2, x.io.printed.items);
            if (x.journal) |j| j.close() catch {};
            return null;
        };
        return x;
    }

    // Goes on as that native program, with those options that are for one, and more.
    fn become(c: *Command, bytes: []const u8, options: []const [:0]const u8, more: ?[]const u8) !i32 {
        if (!native) if (try abouts.of(c.a, bytes)) |x| if (x.site != null) return c.failed("that is a server: `raisin serve PROGRAM` starts it", .{});
        if (c.called != null) return c.failed("raisin serve doesn't run native programs: raisin build --serve makes one that is its own server", .{});
        var argv: std.ArrayList([]const u8) = .empty;
        try argv.append(c.a, c.o.output); // (nothing looks at its name)
        for (options) |x| if (!Options.compiles(x)) try argv.append(c.a, x);
        if (more) |x| if (!c.o.@"resume") try argv.append(c.a, x);
        try argv.append(c.a, "--");
        try argv.appendSlice(c.a, c.args.items);
        abouts.become(c.a, bytes, argv.items) catch |e| return c.failed("a native program can't be started here: {s}", .{files.why(e)});
    }

    fn sayRolledBack(c: *Command, rel: Value) !void {
        const back = rel.object.get("rolledBack") orelse return;
        if (back != .object) return;
        const x = try std.json.parseFromValueLeaky(struct { number: i64, rolledBack: struct { number: i64 }, date: []const u8 }, c.a, rel, .{ .ignore_unknown_fields = true });
        const date = try c.a.dupe(u8, x.date[0..@min(16, x.date.len)]);
        std.mem.replaceScalar(u8, date, 'T', ' ');
        try say(c.a, "raisin: running release {d}{s}: release {d} was rolled back on {s} UTC (change the program, or give --release, to go on from there)\n", .{ x.number, if (c.o.@"resume") "" else ", not the program given", x.rolledBack.number, date });
    }

    // Another program than the journal's release goes on from the state of
    // that, now, or as its server is asked to (--upgrade). An exit status, if
    // there is nothing to run then.
    fn goesOver(c: *Command, kind: ?journals.Kind, current: Value) !?i32 {
        const o = &c.o;
        const k = try c.own();
        if (o.upgrade == .key) {
            print(try std.fmt.allocPrint(c.a, "{s}\n", .{try c.ask([]const u8, "made_of", .{kind})}));
            return 0;
        }
        const x = kind orelse return null;
        if (o.upgrade == .no) {
            if (current == .null or o.copy) return null;
            _ = k.askRelease(Value, c.a, journals.warn, "at_start", .{ x, current }) catch |e| return c.refused(e);
            return null;
        }
        if (o.expect) |must| if (!eql(u8, must.key, try c.ask([]const u8, "made_of", .{x}))) {
            const site: []const u8 = if (o.site == .object) o.site.object.get("program").?.string else x.file;
            try say(c.a, "{s} (or what it loads, or its pages) isn't the same on {s}, which leads, as on {s}: put the new version there too\n", .{ site, must.leads, must.asked });
            return 1;
        };
        k.disk.server = askServer;
        _ = k.askRelease(Value, c.a, print, "upgrade", .{ x, o.upgrade == .check, o.into }) catch |e| return c.refused(e);
        return 0;
    }

    fn refused(c: *Command, e: anyerror) !?i32 {
        const why = c.reason(e);
        if (after(why, "refused: ")) |x| try say(c.a, "{s}\n", .{x}) else try say(c.a, "raisin: not upgraded: {s}\n", .{why});
        return 1;
    }

    fn backUp(c: *Command, has_program: bool) !i32 {
        const a = c.a;
        const o = &c.o;
        const checks: ?[]const u8 = if (o.backup) |b| after(b, "check:") else null;
        if ((o.backup == null) == (o.restore == null) or has_program or o.rollback != null or (o.until != null and o.restore == null) or (o.journal == null) != (checks != null))
            return c.wrong("--backup=DIR and --restore=DIR [--until=...] need a journal (--journal=FILE), --backup=check:DIR none, and each no program", .{});
        const k = try c.own();
        if (checks) |dir| {
            const tmp = try std.fmt.allocPrint(a, "{s}/raisin-check-{d}-{d}", .{ files.env("TMPDIR") orelse "/tmp", std.c.getpid(), files.now() });
            try std.Io.Dir.cwd().createDirPath(files.io, tmp);
            defer std.Io.Dir.cwd().deleteTree(files.io, tmp) catch {};
            const fine = k.askRelease(bool, a, print, "check_backup", .{ dir, tmp }) catch |e| return c.failed("can't check {s}: {s}", .{ dir, c.reason(e) });
            return if (fine) 0 else 1;
        }
        const path = o.journal.?;
        print(if (o.backup) |dir|
            k.ask([]const u8, a, "back_up", .{ path, dir }) catch |e| return c.failed("can't back up {s}: {s}", .{ path, c.reason(e) })
        else
            k.ask([]const u8, a, "restore", .{ path, o.restore.?, o.until }) catch |e| return c.failed("can't restore {s}: {s}", .{ path, c.reason(e) }));
        return 0;
    }
};

fn print(text: []const u8) void {
    files.put(1, text);
}

// What runs the program, for --live: it pauses or stops it, and says when it did.
fn askServer(what: []const u8) anyerror!void {
    files.put(3, what);
    files.put(3, "\n");
    var b: [1]u8 = undefined;
    while (true) {
        const n = std.c.read(0, &b, 1);
        if (n < 0 and std.posix.errno(n) == .INTR) continue;
        if (n <= 0) return error.Gone;
        if (b[0] == '\n') return;
    }
}

// Can there be a PROGRAM.release (journal/recording.ray's release_file)? Most
// programs have none, and needn't wait until what checks it is loaded.
fn mayBeReleased(a: Allocator, file: []const u8) !bool {
    const base = file[0..std.mem.lastIndexOfScalar(u8, file, '.').?];
    if (files.exists(try std.fmt.allocPrint(a, "{s}.release", .{base}))) return true;
    return ends(u8, base, ".serve") and files.exists(try std.fmt.allocPrint(a, "{s}.release", .{base[0 .. base.len - ".serve".len]}));
}

/// raisin build: a program of native code, checked as when it is run.
fn build(a: Allocator, args: []const [:0]const u8) !i32 {
    var o = Options{ .native = true };
    var file: ?[]const u8 = null;
    var output: ?[]const u8 = null;
    var serves = false;
    var more: std.ArrayList([:0]const u8) = .empty;
    var i: usize = 0;
    while (i < args.len) : (i += 1) {
        const x = args[i];
        if (eql(u8, x, "-o") and i + 1 < args.len) {
            i += 1;
            output = args[i];
        } else if (eql(u8, x, "--serve")) {
            serves = true;
        } else if (serves) {
            try more.append(a, x);
        } else if (starts(u8, x, "--") and try o.take(a, x)) {} else if (file == null and ends(u8, x, ".ray")) {
            file = x;
        } else {
            try say(a, "raisin build: what is {s}?\n{s}", .{ x, USAGE });
            return 2;
        }
    }
    if (serves and file == null and o.flags.items.len == 0) return @import("serve.zig").build(a, more.items, output);
    const f = file orelse {
        files.put(2, USAGE);
        return 2;
    };
    var t = Tools{ .a = a, .root = try root(a), .engine = engine.Engine.init() };
    o.output = output orelse f[0 .. f.len - ".ray".len];
    var base: ?*engine.Module = null; // (it has none)
    const r = compile(a, &t, f, &o, &base) catch |x| switch (x) {
        error.Failed => {
            files.put(2, t.why);
            return 1;
        },
        else => return x,
    };
    return r.status;
}

/// The server of file, which serve.ray derived from a program (serve.zig's make), as output.
pub fn compileNative(a: Allocator, t: *Tools, file: []const u8, flags: []const []const u8, forms: []const u8, mode: []const u8, site: Site, output: []const u8) !i32 {
    var o = Options{ .native = true, .output = output, .forms = forms, .site_ = site };
    try o.flags.appendSlice(a, flags);
    if (mode.len > 0) o.mode = mode;
    var base: ?*engine.Module = null; // (it has none)
    return (try compile(a, t, file, &o, &base)).status;
}

// raisin's own directory: the one that has bin/, with this program.
pub fn root(a: Allocator) ![]const u8 {
    if (files.env("RAISIN_ROOT")) |r| return files.resolve(a, r);
    const bin = try std.process.executableDirPathAlloc(files.io, a);
    return std.fs.path.dirname(bin).?;
}

const Compiled = union(enum) { bytes: []const u8, status: i32 };

// base: gets the base that the program is compiled against, unless it is whole.
fn compile(a: Allocator, t: *Tools, file: []const u8, o: *Options, base: *?*engine.Module) !Compiled {
    if (o.compiler) |c| try t.useCompiler(files.read(a, c) catch |x| {
        try say(a, "raisin: {s}, open '{s}'\n", .{ files.why(x), c });
        return .{ .status = 1 };
    });
    // (and with its pages, which say what is no file that it writes:
    // compiler/ext/files.ray)
    const forms: []const []const u8 = if (o.forms) |d| t.formOptions(d) catch |x| {
        try say(a, "raisin: {s}, scandir '{s}'\n", .{ files.why(x), d });
        return .{ .status = 1 };
    } else &.{};
    const flags = try std.mem.concat(a, []const u8, &.{ o.flags.items, forms });
    if (!files.exists(file)) {
        try say(a, "raisin: ENOENT: no such file or directory, stat '{s}'\n", .{file});
        return .{ .status = 1 };
    }
    // checked before it is compiled
    var warnings: []const u8 = "";
    if (!o.compile_only) {
        const c = try t.check(file, o.flags.items, forms);
        if (c.status != .fine) {
            _ = if (o.whole or o.native) try t.compile(file, flags) else (try t.compileBased(file, flags)).bytes; // (a compile error is told first)
            files.put(2, c.text);
            files.put(2, if (c.status == .errors) "raisin: not run: it has type errors\n" else "raisin: the type checker failed\n");
            return .{ .status = if (c.status == .errors) 1 else 3 };
        }
        warnings = c.text;
    }
    if (o.native) {
        if (!eql(u8, o.mode, "play") and try mayBeReleased(a, file)) {
            const k = try Keepers.start(t);
            const said = k.askRelease(struct { errors: ?[]const u8 }, a, journals.warn, "check_release", .{ file, try t.checkOptions(o.flags.items, o.forms), o.mode, o.publishes.items }) catch |x| {
                if (x == error.Failed) t.why = try std.fmt.allocPrint(a, "raisin: {s}\n", .{k.why});
                return x;
            };
            if (said.errors) |x| {
                files.put(2, x);
                return .{ .status = 1 };
            }
        }
        files.put(2, warnings);
        try @import("native.zig").build(t, file, flags, try t.checkOptions(o.flags.items, o.forms), o.site_, o.output);
        return .{ .status = 0 };
    }
    const bytes = if (o.whole) try t.compile(file, flags) else blk: {
        const x = try t.compileBased(file, flags);
        base.* = x.base;
        break :blk x.bytes;
    };
    files.put(2, warnings);
    if (o.compile_only) return .{ .status = 0 };
    return .{ .bytes = bytes };
}
