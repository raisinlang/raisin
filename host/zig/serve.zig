//! raisin serve: a program with reactive variables as a web server
//! (EXTENSIONS.md, "Serving reactive programs"). Every request is answered by
//! serve/serve.ray, a raisin program that runs here (system.zig), and calls
//! the program that is served, which runs here too, in the same thread and the
//! same V8. This answers what serve/host.ray asks. Connections have threads of
//! their own (web.zig), whose requests wait for that one.
//!
//! One of several copies: cluster.zig. Pages on other cores: readers.zig. In front of groups of
//! events, each with a server of its own: groups.zig.
const std = @import("std");
const files = @import("files.zig");
const command = @import("command.zig");
const disk = @import("disk.zig");
const web = @import("web.zig");
const Raisin = @import("system.zig").Raisin;
const engines = @import("engine.zig");
const native = engines.native;
const abouts = @import("about.zig");
const sites = @import("site.zig");
const Values = if (native) struct { // (none yet: it is told in text)
    fn clear(_: *@This()) void {}
} else engines.own.Program.Values;
const Signer = @import("auth.zig").Signer;
const auth = @import("auth.zig");
const live = @import("live.zig");
const rooms = @import("room.zig");
const Room = rooms.Room;
const balance = @import("balance.zig");
const Grpc = @import("grpc.zig").Grpc;
const h2 = @import("h2.zig");
const clusters = @import("cluster.zig");
const Cluster = clusters.Cluster;
const Passer = @import("pass.zig").Passer;
const Checks = @import("checks.zig").Checks;
const pages = @import("pages.zig");
const Readers = @import("readers.zig").Readers;
const groups = @import("groups.zig");
const divide = @import("divide.zig");
const Keys = @import("keys.zig").Keys;

const Allocator = std.mem.Allocator;
const Value = std.json.Value;
const c = std.c;
const gpa = std.heap.c_allocator;
const load = @import("load.zig");
const proto = @import("proto.zig");
const eql = std.mem.eql;
const starts = std.mem.startsWith;
const after = @import("plain.zig").after;

const USAGE = if (native)
    \\usage: PROGRAM [--addr=HOST:PORT|unix:PATH] [--journal=FILE|none] [--proxy] [--secret=FILE]
    \\               [--grpc=HOST:PORT] [--grpc_target=[SERVICE=]HOST:PORT]... [--grpc_timeout=DURATION] [--now=TIME]
    \\               [--release] [--mode=play [--fresh]|releasable|safe] [--replay]
    \\               [--readers=N] [--independent-by=FIELD [--related-by=FIELD [--spread=N]] [--groups=N|auto]]
    \\               [--join=HOST:PORT,... [--address=HOST:PORT] [--cluster=FILE] [--backups=N] [--replace-after=DURATION|off] [--balance=on|off] [--backups_timeout=DURATION] [--backups_log=N] [--backups_check=N]]
    \\       PROGRAM --servers|--load|--balance=now|--divide=K[,VALUE]|--remove=HOST:PORT|--failover[=HOST:PORT] [--accept-loss] [--cluster=FILE]
    \\       PROGRAM [--journal=FILE] --upgrade[=check] [--mode=...] [--replay] [--release]
    \\       PROGRAM --rollback[=check|=accept:LIST] [--journal=FILE]
    \\       PROGRAM --backup=DIR|--restore=DIR [--until=TIME|--until=NUMBER] [--journal=FILE]
    \\       PROGRAM --backup=check:DIR
    \\
else
    \\usage: raisin serve [--addr=HOST:PORT|unix:PATH] [--templates=DIR] [--journal=FILE|none] [--proxy] [--secret=FILE]
    \\              [--descriptor_set=FILE [--grpc=HOST:PORT] [--grpc_target=[SERVICE=]HOST:PORT]... [--grpc_timeout=DURATION]] [--now=TIME] [--release] [--mode=play [--fresh]|releasable|safe] [--replay]
    \\              [--readers=N] [--independent-by=FIELD [--related-by=FIELD [--spread=N]] [--groups=N|auto]]
    \\              [--join=HOST:PORT,... [--address=HOST:PORT] [--cluster=FILE] [--backups=N] [--replace-after=DURATION|off] [--balance=on|off] [--backups_timeout=DURATION] [--backups_log=N] [--backups_check=N]]
    \\              [--globalreassign] [--recursion] [--starlarkcompat] <program.ray>
    \\       raisin serve --servers|--load|--balance=now|--divide=K[,VALUE]|--remove=HOST:PORT|--failover[=HOST:PORT] [--accept-loss] [--cluster=FILE] <program.ray>
    \\       raisin serve --rollback[=check|=accept:LIST] <program.ray>|--journal=FILE
    \\       raisin serve [--journal=FILE] --upgrade[=check] [--templates=DIR] [--descriptor_set=FILE] [--mode=...] [--replay] [--release] <program.ray>
    \\       raisin serve --backup=DIR|--restore=DIR [--until=TIME|--until=NUMBER] <program.ray>|--journal=FILE
    \\       raisin serve --backup=check:DIR
    \\
;

// (as question.zig's ask says it)
const NO_PROMPT = "{\"error\": \"this server can't answer: a question is compiled, and a server that raisin build made has no compiler. `raisin serve` has\"}";

pub const MAKE = "--%upgrade";
pub const AT = "--%at=";
const WITH = "--%with="; // ... and an option for raisin, which it runs for that
const MANY = 1 << 20; // about the most bytes that one answer of the program's holds

pub const Options = struct {
    addr: []const u8 = "localhost:8080",
    program: []const u8 = "",
    templates: []const u8 = "",
    journal: []const u8 = "",
    secret: []const u8 = "",
    now: []const u8 = "",
    proxy: bool = false,
    release: bool = false,
    fresh: bool = false,
    alone: bool = false, // --join=none
    among: clusters.Options = .{}, // several servers
    builds: bool = false, // raisin build --serve
    play: bool = false,
    mode: []const u8 = "",
    replay: bool = false,
    calls: bool = false, // though it plays
    readers: u32 = 0,
    group: []const u8 = "", // K/N: it is one of those that groups.zig starts
    epoch: u32 = 0, // the last division of that group, as the server in front knows it
    split: []const u8 = "", // how the events are split (keys.zig)
    related: []const u8 = "", // ... the methods whose requests name only the --related-by field, with a comma after each
    grpc: []const u8 = "",
    targets: std.ArrayList([]const u8) = .empty,
    timeout: []const u8 = "30s", // of requests and calls
    rollback: []const u8 = "", // the option
    backup: std.ArrayList([]const u8) = .empty, // the options
    upgrade: enum { no, ask, check, make, make_check, make_key } = .no, // (make: what the server that is asked has another process do)
    more: std.ArrayList([]const u8) = .empty,
    on: ?On = null, // (native)
    @"resume": bool = false, // (native: this is the journal's current release, whatever began it)
    at: []const u8 = "", // (native: the file that was started, which this one took the place of)
    given: std.ArrayList([]const u8) = .empty, // the names of all
    run: std.ArrayList([]const u8) = .empty, // what the program is run with
    all: std.ArrayList([]const u8) = .empty, // as given
    compiler: std.ArrayList([]const u8) = .empty, // of that, what the checker is to know

    // false: that isn't one of them
    pub fn take(o: *Options, a: Allocator, x: []const u8) !bool {
        if (native) {
            for ([_][]const u8{ "--templates", "--descriptor_set", "--globalreassign", "--recursion", "--starlarkcompat" }) |y| if (starts(u8, x, y)) return false; // (it is built with them)
            if (eql(u8, x, "--resume")) {
                o.@"resume" = true;
                return true;
            }
            if (after(x, AT)) |v| {
                o.at = v;
                return true;
            }
            if (after(x, On.OPTION)) |v| {
                const on = std.json.parseFromSliceLeaky(On, a, v, .{}) catch return false;
                // (what this process starts isn't to keep them)
                for ([_]?c.fd_t{ if (on.addr) |y| y.fd else null, if (on.grpc) |y| y.fd else null, on.lock, on.to }) |fd| if (fd) |z| {
                    _ = c.fcntl(z, c.F.SETFD, @as(c_int, c.FD_CLOEXEC));
                };
                o.on = on;
                return true;
            }
        }
        try o.given.append(a, x[0 .. std.mem.indexOfScalar(u8, x, '=') orelse x.len]);
        inline for (.{ "addr", "templates", "journal", "secret", "now" }) |name| if (after(x, "--" ++ name ++ "=")) |v| {
            @field(o, name) = v;
            return true;
        };
        if (eql(u8, x, "--proxy")) {
            o.proxy = true;
        } else if (after(x, WITH)) |v| {
            try o.more.append(a, v);
        } else if (eql(u8, x, "--fresh")) {
            o.fresh = true;
        } else if (eql(u8, x, "--join=none")) {
            o.alone = true;
        } else if (after(x, "--readers=")) |v| {
            o.readers = std.fmt.parseInt(u32, v, 10) catch return false;
            if (o.readers > 1000) return false;
        } else if (after(x, "--%peers=")) |v| {
            o.among.peers = v;
        } else if (eql(u8, x, "--%founds")) {
            o.among.founds = true;
        } else if (after(x, "--%related=")) |v| {
            o.related = v;
        } else if (after(x, groups.GROUP)) |v| {
            const colon = std.mem.indexOfScalar(u8, v, ':') orelse return false;
            o.group = v[colon + 1 ..];
            o.among.group = std.fmt.parseInt(u16, v[0..colon], 10) catch return false;
            try o.run.append(a, try with(a, "--keys=", o.group));
        } else if (after(x, "--%half=")) |v| {
            o.among.half = std.fmt.parseInt(u16, v, 10) catch return false;
        } else if (after(x, "--%epoch=")) |v| {
            o.epoch = std.fmt.parseInt(u32, v, 10) catch return false;
        } else if (after(x, "--%split=")) |v| {
            o.split = v;
        } else if (try o.takeServers(a, x)) {} else if (eql(u8, x, "--mode=play") or eql(u8, x, "--mode=releasable") or eql(u8, x, "--mode=safe") or eql(u8, x, "--replay") or eql(u8, x, "--release")) {
            o.release = o.release or eql(u8, x, "--release");
            o.play = o.play or eql(u8, x, "--mode=play");
            o.replay = o.replay or eql(u8, x, "--replay");
            if (after(x, "--mode=")) |v| o.mode = v;
            try o.run.append(a, x);
        } else if (after(x, "--grpc=")) |v| {
            o.grpc = v;
        } else if (after(x, "--grpc_target=")) |v| {
            try o.targets.append(a, v);
        } else if (after(x, "--grpc_timeout=")) |v| {
            o.timeout = v;
            if (milliseconds(v) == null) return false;
        } else if (eql(u8, x, "--calls")) {
            o.calls = true;
        } else if (eql(u8, x, "--rollback") or after(x, "--rollback=") != null) {
            o.rollback = x;
        } else if (after(x, "--backup=") != null or after(x, "--restore=") != null or after(x, "--until=") != null) {
            try o.backup.append(a, x);
        } else if (for ([_][]const u8{ "--upgrade", "--upgrade=check", MAKE, MAKE ++ "=check", MAKE ++ "=key" }, 1..) |y, i| {
            if (eql(u8, x, y)) break i;
        } else null) |i| {
            o.upgrade = @fromBackingInt(@intCast(i));
        } else if (after(x, "--descriptor_set=") != null or eql(u8, x, "--globalreassign") or eql(u8, x, "--recursion") or eql(u8, x, "--starlarkcompat")) {
            try o.run.append(a, x);
            try o.compiler.append(a, x);
        } else return false;
        return true;
    }

    fn takeServers(o: *Options, a: Allocator, x: []const u8) !bool {
        const y = &o.among;
        inline for (.{ "join", "address", "cluster", "remove" }) |name| if (after(x, "--" ++ name ++ "=")) |v| {
            @field(y, name) = v;
            return if (eql(u8, name, "join") or eql(u8, name, "address") or eql(u8, name, "remove")) (clusters.addresses(a, v) catch return false).len > 0 else true;
        };
        if (after(x, "--backups=")) |v| {
            y.backups = std.fmt.parseInt(u32, v, 10) catch return false;
        } else if (after(x, "--replace-after=")) |v| {
            const ms = if (eql(u8, v, "off")) 0 else milliseconds(v) orelse return false;
            if (ms > 1000 * 86400 * 24 or ms == 0 and !eql(u8, v, "off")) return false;
            y.replace_after = @intCast(ms);
        } else if (after(x, "--backups_log=")) |v| {
            y.log = std.fmt.parseInt(u32, v, 10) catch return false;
        } else if (after(x, "--backups_check=")) |v| {
            y.check = std.fmt.parseInt(u32, v, 10) catch return false;
            if (y.check == 0) return false;
        } else if (after(x, "--backups_timeout=")) |v| {
            const ms = milliseconds(v) orelse return false;
            if (ms < 50 or ms > 60_000) return false;
            y.timeout = @intCast(ms);
        } else if (eql(u8, x, "--failover")) {
            y.failover = "";
        } else if (after(x, "--failover=")) |v| {
            y.failover = v;
            return (clusters.addresses(a, v) catch return false).len == 1;
        } else if (eql(u8, x, "--accept-loss")) {
            y.accept_loss = true;
        } else if (eql(u8, x, "--servers")) {
            y.servers = true;
        } else if (eql(u8, x, "--balance=on") or eql(u8, x, "--balance=off")) {
            y.balance = @intFromBool(eql(u8, x, "--balance=on"));
        } else if (eql(u8, x, "--balance=now")) {
            y.balances = .now;
        } else if (after(x, balance.STARTED)) |v| {
            y.balances = std.meta.stringToEnum(balance.When, v) orelse return false;
        } else if (after(x, "--divide=")) |v| {
            y.divide = v;
            const n = std.fmt.parseInt(u32, v[0 .. std.mem.indexOfScalar(u8, v, ',') orelse v.len], 10) catch return false;
            return n > 0;
        } else if (eql(u8, x, "--load")) {
            y.load = true;
        } else return false;
        return true;
    }
};

/// What a native server has from the one whose place it took, in the same process: what
/// listens, and holds the journal's lock, and who asked for that (live.zig's toldBy).
const On = struct {
    const OPTION = "--%on=";
    const At = struct { fd: c.fd_t, name: []const u8 };
    addr: ?At,
    grpc: ?At,
    lock: c.fd_t,
    to: ?c.fd_t = null,
    held_at: i64 = 0,
    status: i32 = 0,
};

/// The exit status.
pub fn run(a: Allocator, args: []const [:0]const u8) !i32 {
    var o = Options{};
    if (groups.wanted(args) or try groups.joins(a, args)) return groups.run(a, args);
    const site = try siteOf(a, &o);
    for (args, 0..) |x, i| {
        if (starts(u8, x, "--")) {
            if (try o.take(a, x)) {
                try o.all.append(a, x);
                continue;
            }
            say("unknown option {s}", .{x});
        } else if (!native and i + 1 == args.len) {
            o.program = x;
            break;
        }
        files.put(2, USAGE);
        return 2;
    }
    if ((o.among.servers or o.among.load or o.among.balances != null or o.among.divide.len > 0 or o.among.remove.len > 0 or o.among.failover != null)) {
        const journal = if (o.journal.len > 0) o.journal else try ownJournal(a, &o);
        const at = try where(a, &o);
        if (o.among.load and !try clusters.knows(a, o.among, at)) return load.reportOf(a, journal);
        return clusters.command(a, o.among, at, journal);
    }
    const beside = o.backup.items.len > 0 or o.rollback.len > 0;
    if (o.program.len == 0 and !beside) {
        files.put(2, USAGE);
        return 2;
    }
    const s = try gpa.create(Serve);
    s.* = .{ .a = a, .o = o, .shared = undefined };
    s.asked.site = site;
    s.began_at = files.now();
    Serve.readersOf = s;
    if (o.group.len > 0 and o.upgrade == .no and !beside) (try std.Thread.spawn(.{ .stack_size = 1 << 20 }, Serve.untilAlone, .{s})).detach();
    return (if (beside) s.runBeside() else if (o.upgrade == .ask or o.upgrade == .check) s.askUpgrade() else if (o.upgrade != .no) s.makeUpgrade() else s.run()) catch |e| {
        if (e != error.Failed) return e;
        say("{s}", .{std.mem.trimEnd(u8, s.why, "\n")});
        if (o.upgrade != .no) files.put(2, "Not upgraded: the server goes on as before.\n");
        s.end();
        return 1;
    };
}

/// A server without a journal, from its start to its end, with a few pages asked for, all in this thread: for a process that stays to be
/// warm for that (stay.zig). What went wrong, or null.
pub fn warms(a: Allocator, options: []const []const u8, program: []const u8) !?[]const u8 {
    const s = try gpa.create(Serve);
    s.* = .{ .a = a, .o = .{ .program = program }, .shared = undefined };
    for (options) |x| std.debug.assert(try s.o.take(a, x));
    s.warm(a) catch |e| return s.reason(e);
    return null;
}

/// What a native server is served from: a part of its own file. null: this isn't one.
pub fn siteOf(a: Allocator, o: *Options) !?*const sites.Site {
    if (!native) return null;
    const about = try a.create(abouts.About);
    about.* = try abouts.ofSelf(a) orelse return error.InvalidExe;
    const site = &(about.site orelse return error.InvalidExe);
    o.at = try where(a, o); // (while it is there: another may take its place)
    o.program = site.program;
    o.templates = site.templates;
    if (site.descriptor.len > 0) try o.compiler.append(a, try with(a, "--descriptor_set=", site.descriptor));
    return site;
}

/// The file that is served, beside which the servers' file is.
pub fn where(a: Allocator, o: *const Options) ![]const u8 {
    if (!native) return o.program;
    if (o.at.len > 0) return o.at;
    const all = try std.process.executablePathAlloc(files.io, a);
    const here = try with(a, try files.resolve(a, "."), "/");
    return after(all, here) orelse all;
}

fn ownJournal(a: Allocator, o: *const Options) ![]const u8 {
    const at = try where(a, o);
    return with(a, if (!native and std.mem.endsWith(u8, at, ".ray")) at[0 .. at.len - ".ray".len] else at, ".journal");
}

/// Where its events are: the program's own journal, unless --journal says.
pub fn journalOf(a: Allocator, o: *const Options) ![]const u8 {
    if (eql(u8, o.journal, "none")) return "";
    if (o.journal.len > 0) return o.journal;
    const own = try ownJournal(a, o);
    // (one that only plays doesn't begin it, as no release could be made from it then)
    return if (o.play and !try begun(a, own)) with(a, own, ".play") else own;
}

pub fn begun(a: Allocator, journal: []const u8) !bool {
    for ([_][]const u8{ "", ".snapshot", ".groups" }) |x| if (files.exists(try with(a, journal, x))) return true;
    return false;
}

/// Has this process be the only one that holds this file, for as long as it runs or the result is open.
/// error.Failed: why.
pub fn lockFile(a: Allocator, path: []const u8, why: *[]const u8) !c.fd_t {
    const fd = c.open(try a.dupeSentinel(u8, path, 0), .{ .ACCMODE = .RDWR, .CREAT = true, .CLOEXEC = true }, @as(c.mode_t, 0o600));
    if (fd < 0) {
        why.* = try std.fmt.allocPrint(a, "{s}: it can't be opened", .{path});
        return error.Failed;
    }
    for (0..100) |i| {
        if (i == 10) say("{s}: waiting for the server that has it to end", .{path});
        if (c.flock(fd, c.LOCK.EX | c.LOCK.NB) == 0) return fd;
        pause(100);
    }
    _ = c.close(fd);
    why.* = try std.fmt.allocPrint(a, "{s}: another server runs with this journal", .{path});
    return error.Failed;
}

fn say(comptime f: []const u8, args: anytype) void {
    std.debug.print("raisin: " ++ f ++ "\n", args);
}

/// Builds the server of a program (raisin build --serve): its file. The exit status.
pub fn build(a: Allocator, args: []const [:0]const u8, output: ?[]const u8) !i32 {
    if (native) return error.Unsupported;
    var o = Options{ .addr = "none", .journal = "none", .builds = true };
    for (args, 0..) |x, i| {
        const name = x[0 .. std.mem.indexOfScalar(u8, x, '=') orelse x.len];
        const takes = for ([_][]const u8{ "--templates", "--descriptor_set", "--globalreassign", "--recursion", "--starlarkcompat", "--mode" }) |y| {
            if (eql(u8, name, y)) break true;
        } else false;
        if (takes and try o.take(a, x)) continue;
        if (!starts(u8, x, "--") and i + 1 == args.len) {
            o.program = x;
            break;
        }
        say("build --serve: what is {s}?", .{x});
        return 2;
    }
    if (!std.mem.endsWith(u8, o.program, ".ray")) {
        say("build --serve needs a program (.ray)", .{});
        return 2;
    }
    const s = try gpa.create(Serve);
    s.* = .{ .a = a, .o = o, .shared = undefined };
    return s.make(output orelse o.program[0 .. o.program.len - ".ray".len]) catch |e| {
        if (e != error.Failed) return e;
        say("{s}", .{std.mem.trimEnd(u8, s.why, "\n")});
        return 1;
    };
}

/// What the thread of the program is to do; it is of the one who asks, who waits.
const Job = struct {
    kind: enum { page, answered, tick, stop, held, grpc, agreed, pack, hand, spare, part, said, divides, divide },
    held: *live.Switch = undefined,
    a: Allocator = gpa,
    request: Page = undefined,
    question: Raw = .{},
    said: Raw = .{},
    answer: web.Answer = .{},
    packing: *clusters.Packing = undefined,
    status: i32 = 0, // of stop
    elsewhere: bool = false, // another copy of the server is to answer
    asks: ?[]const u8 = null, // a question at the prompt, in place of an answer
    text: []const u8 = "", // of part and said: what is asked
    epoch: ?u32 = null, // what whoever asks knows of the group's divisions
    halves: clusters.Halves = .{}, // of divides and divide: what comes of it
    moment: Readers.Moment = .{}, // of said: when that counts
    got: ?[]const u8 = null, // ... and what came of it
    done: std.Io.Event = .unset,
};

/// (native) How many ms the thread that runs the program waits for work before it collects garbage: RAISIN_GC_IDLE
/// (default 5; 0 or "off": it doesn't).
fn idleWait() ?i64 {
    const S = struct {
        var ms: ?i64 = null;
        var read = false;
    };
    if (!S.read) {
        S.read = true;
        const v = files.env("RAISIN_GC_IDLE") orelse "5";
        S.ms = if (std.fmt.parseInt(i64, v, 10)) |n| (if (n > 0) n else null) else |_| null;
    }
    return S.ms;
}

pub const Serve = struct {
    handler: web.Handler = .{ .answer = answerPage },
    asked: Raisin.Asked = .{ .answer = answerQuestion, .leaves = leaves, .print = print },
    a: Allocator, // for as long as it runs
    o: Options,
    shared: command.Shared,
    disk: disk.Disk = .{},
    ray: *Raisin = undefined, // serve/main.ray
    signer: Signer = undefined,
    values: Values = undefined, // that the program gives serve.ray
    fixed: ?f64 = null, // --now, in seconds
    called: ?*command.Called = null, // the program
    how: ?[]const u8 = null, // it has ended
    why: []const u8 = "", // of error.Failed

    mutex: std.Io.Mutex = .init,
    more: std.Io.Condition = .init,
    jobs: std.ArrayList(*Job) = .empty, // (with mutex)
    ticks: bool = false, // is there one among them?
    looks: Job = .{ .kind = .grpc },
    server: ?*web.Server = null,
    switcher: live.Server = .{ .begin = beginSwitch, .pause = pause_, .waits = waits, .stop = stopProgram, .again = again, .passes = passes },
    switches: ?*live.Listener = null,
    set: []const u8 = "", // the descriptor set that it was started with
    grpc: ?*Grpc = null,
    plan: ?Value = null, // serve/grpc.ray's, of the program that is to start
    over_by: ?*live.Switch = null, // (native) what has it go over to another release now
    grpc_at: ?On.At = null, // where gRPC is served
    locked: c.fd_t = -1, // the journal's lock
    room: ?*Room = null, // on the journal's disk
    keeper: balance.Keeper = undefined, // of one of several servers
    is_up: std.atomic.Value(bool) = .init(false), // (a group) does it do what it is asked?
    is_full: bool = false, // does it end as its disk is?
    meter: load.Meter = .{},
    ledger: ?*load.Ledger = null, // null: nothing is kept, or the server in front does it
    readers: ?*Readers = null, // that make pages too
    conf: []const u8 = "", // what serve.ray was started with
    ran: []const u8 = "", // the release that this is of ("": it is starting)
    began_at: i64 = 0,

    // of several copies of the server (cluster.zig)
    cluster: ?*Cluster = null,
    clustered: clusters.Work = .{ .changed = changed, .pack = pack, .dies = dies, .page = pageOf, .removed = removed, .spare = spare, .hands = handsOver, .noted = noted_, .divides = divides, .splits = splits },
    checks: Checks = .{ .every = 1000 },
    leading: bool = false, // does the program take events here?
    led: u64 = 0, // the first entry of this copy as leader
    mends: bool = false, // is the program to start again from the journal, as it had events that don't count?
    seen: u64 = 0, // while the program doesn't run: up to which entry it was seen what they are
    epoch: u32 = 0, // the last division that the program had
    split: []const u8 = "", // how the events are split (with mutex)
    owned: []const u8 = "", // the last line about that that the program had
    owned_of: []const u8 = "", // ... of which text
    forked: bool = false, // was it a shadow until now?
    agrees: Job = .{ .kind = .agreed },
    agrees_noted: bool = false, // is that among jobs? (with mutex)

    fn failed(s: *Serve, comptime f: []const u8, args: anytype) error{ Failed, OutOfMemory } {
        s.why = try std.fmt.allocPrint(s.a, f, args);
        return error.Failed;
    }

    // ---- a group that is divided (divide.zig)

    fn divides(w: *clusters.Work, a: Allocator, how: []const u8, really: bool) anyerror!clusters.Halves {
        const s = atWork(w);
        var j = Job{ .kind = if (really) .divide else .divides, .a = a, .text = how };
        try s.do(&j);
        if (j.elsewhere) return .{ .elsewhere = true };
        return j.halves;
    }

    // Whether the program can be, or that it is. Which it wasn't, if this returns an error, but for the copy that leads next.
    fn halve(s: *Serve, j: *Job) !void {
        if (!s.leading or s.mends) {
            j.elsewhere = true;
            return;
        }
        s.afterwards();
        const a = j.a;
        const x = try std.json.parseFromSliceLeaky(divide.Split, a, j.text, .{ .ignore_unknown_fields = true });
        if (x.new <= s.epoch) return;
        _ = try s.call("said", .{try x.text(a, ".divides ", 0)});
        var lines = std.mem.splitScalar(u8, s.ray.body, '\n');
        while (lines.next()) |l| {
            if (after(l, "%undivided ")) |why| j.halves.why = try a.dupe(u8, std.mem.trim(u8, why, " "));
            if (after(l, "%divides ")) |n| j.halves.text = try a.dupe(u8, std.mem.trim(u8, n, " "));
        }
        if (j.halves.why.len > 0 or j.halves.text.len == 0) {
            if (j.halves.why.len == 0) j.halves.why = "the program can't say whether it can be";
            return;
        }
        if (j.kind == .divides) return;
        const own = s.cluster.?.address;
        divide.at_("going", own);
        const began_ = files.now();
        // (--readers may have it before the call is over)
        s.cluster.?.epoch.store(x.new, .release);
        errdefer s.cluster.?.epoch.store(s.epoch, .release);
        _ = try s.call("line", .{try x.text(a, divide.LINE, 0)});
        try s.halved(&x);
        if (s.grpc) |g| g.after();
        say("group {d} has half of it from now on (it took {d} ms to drop that)", .{ x.new, @divFloor(files.now() - began_, std.time.ns_per_ms) });
        divide.at_("divided", own);
    }

    // The program was given that line.
    fn halved(s: *Serve, x: *const divide.Split) !void {
        s.epoch = @max(s.epoch, x.new);
        s.cluster.?.epoch.store(s.epoch, .release);
        if (s.grpc) |g| try g.apart(x, s.keysNow());
    }

    /// Does whoever asks not know yet that the group was divided?
    pub fn isStale(s: *const Serve, epoch: ?u32) bool {
        return if (epoch) |n| if (s.cluster) |k| n < k.epoch.load(.acquire) else false else false;
    }

    fn splits(w: *clusters.Work, text: []const u8) void {
        const s = atWork(w);
        {
            s.mutex.lockUncancelable(files.io);
            defer s.mutex.unlock(files.io);
            if (eql(u8, text, s.split)) return;
            s.split = gpa.dupe(u8, text) catch return; // (seldom)
        }
        changed(w);
    }

    fn keysNow(s: *Serve) ?*const Keys {
        s.mutex.lockUncancelable(files.io);
        const text = s.split;
        s.mutex.unlock(files.io);
        if (text.len == 0) return null;
        var why: []const u8 = "";
        return Keys.of(s.a, text, if (s.grpc) |g| g.pool.methods else &.{}, &why) catch null;
    }

    // Tells the program by which keys the groups go, if it wasn't told so.
    fn ownsNow(s: *Serve) !void {
        if (s.split.ptr == s.owned_of.ptr or s.cluster.?.shadows()) return;
        s.owned_of = s.split;
        const k = s.keysNow() orelse return;
        const line = try divide.owns(s.a, k);
        if (eql(u8, line, s.owned)) return;
        _ = try s.call("line", .{line});
        s.owned = line;
    }

    // ---- one of several copies (cluster.zig)

    fn atWork(w: *clusters.Work) *Serve {
        return @alignCast(@fieldParentPtr("clustered", w));
    }

    // (by any thread)
    fn changed(w: *clusters.Work) void {
        const s = atWork(w);
        s.mutex.lockUncancelable(files.io);
        defer s.mutex.unlock(files.io);
        if (s.agrees_noted) return;
        s.agrees_noted = true;
        s.jobs.append(gpa, &s.agrees) catch @panic("no memory");
        s.more.signal(files.io);
    }

    fn pack(w: *clusters.Work, p: *clusters.Packing) void {
        const j = p.a.create(Job) catch return p.done.set(files.io);
        j.* = .{ .kind = .pack, .packing = p };
        atWork(w).give(j) catch p.done.set(files.io);
    }

    fn dies(w: *clusters.Work, why: []const u8) void {
        say("copies: {s}", .{why});
        var j = Job{ .kind = .stop, .status = 1 };
        atWork(w).do(&j) catch {};
    }

    fn removed(w: *clusters.Work) void {
        const s = atWork(w);
        say("servers: {s} was removed: this server ends", .{s.cluster.?.address});
        const until = h2.clock() + 5000;
        if (s.grpc) |g| g.drain(until);
        if (s.server) |x| x.close(5000);
        s.cluster.?.forgets();
        s.stop();
    }

    // (by any thread) It goes on, but as a server without a copy: as if it was started again.
    fn spare(w: *clusters.Work) void {
        const s = atWork(w);
        say("servers: {s} is to have no copy any more", .{s.cluster.?.address});
        // (those that come now wait until it was started again: it listens all the time)
        const until = h2.clock() + 2000;
        if (s.grpc) |g| {
            g.hold(until);
            if (g.passer) |p| p.stop(until);
            if (g.server) |*x| while (x.open() > 0 and h2.clock() < until) pause(5);
        }
        if (s.server) |x| x.hold(@intCast(@max(until - h2.clock(), 0)));
        var j = Job{ .kind = .spare };
        s.do(&j) catch {};
    }

    const AGAIN = "RAISIN_AGAIN"; // what listens already, for the process that startAgain makes of this one
    const Again = struct { addr: ?On.At = null, grpc: ?On.At = null };

    fn startAgain(s: *Serve) !noreturn {
        const a = s.a;
        try s.cluster.?.giveUp();
        const x = Again{ .addr = if (s.server) |w| .{ .fd = w.fd, .name = w.name } else null, .grpc = s.grpc_at };
        for ([_]?On.At{ x.addr, x.grpc }) |y| if (y) |z| {
            _ = c.fcntl(z.fd, c.F.SETFD, @as(c_int, 0));
        };
        var argv: std.ArrayList(?[*:0]const u8) = .empty;
        const own = c.open("/proc/self/cmdline", .{}, @as(c.mode_t, 0));
        const buf = try a.alloc(u8, 1 << 20);
        const n = c.read(own, buf.ptr, buf.len);
        if (n <= 0) return error.InputOutput;
        var given = std.mem.splitScalar(u8, std.mem.trimEnd(u8, buf[0..@intCast(n)], "\x00"), 0);
        while (given.next()) |y| if (!starts(u8, y, On.OPTION)) try argv.append(a, try a.dupeSentinel(u8, y, 0));
        if (native) {
            const had = for (argv.items) |y| {
                if (starts(u8, std.mem.span(y.?), AT)) break true;
            } else false;
            if (!had) try argv.append(a, try a.dupeSentinel(u8, try with(a, AT, try where(a, &s.o)), 0));
        }
        try argv.append(a, null);
        var env: std.ArrayList(?[*:0]const u8) = .empty;
        var it = files.environ.iterator();
        while (it.next()) |e| if (!eql(u8, e.key_ptr.*, AGAIN)) try env.append(a, try std.fmt.allocPrintSentinel(a, "{s}={s}", .{ e.key_ptr.*, e.value_ptr.* }, 0));
        try env.append(a, try std.fmt.allocPrintSentinel(a, "{s}={f}", .{ AGAIN, std.json.fmt(x, .{}) }, 0));
        try env.append(a, null);
        _ = c.execve(try a.dupeSentinel(u8, try @import("engine.zig").ownPath(a), 0), @ptrCast(argv.items.ptr), @ptrCast(env.items.ptr));
        return error.InputOutput;
    }

    // (by any thread) Has another copy lead. This one goes on, and may lead again.
    fn handsOver(w: *clusters.Work) void {
        const s = atWork(w);
        s.yields();
        s.cluster.?.handing.store(false, .release);
        changed(w);
    }

    fn yields(s: *Serve) void {
        const k = s.cluster.?;
        k.successor();
        k.handing.store(true, .release);
        if (s.grpc) |g| g.idle(h2.clock() + 250);
        var j = Job{ .kind = .hand };
        s.do(&j) catch {};
        const last = h2.clock() + 2000;
        if (!j.elsewhere) while (k.copies.?.now().role == .leader and h2.clock() < last) pause(2);
    }

    // The program was started, from the journal: from now on the copies agree on its lines.
    fn attach(s: *Serve) !void {
        const k = s.cluster orelse return;
        const x = s.called orelse return;
        if (x.journal) |j| j.cluster = k;
        s.afterwards();
        var arena: std.heap.ArenaAllocator = .init(gpa);
        defer arena.deinit();
        s.checks.every = k.o.check;
        try k.begun(if (x.journal) |j| j.size else 0);
        try s.checks.begin(arena.allocator(), s.o.journal, try @import("calls.zig").releaseNow(arena.allocator(), s.o.journal));
    }

    // What the copies agreed on by now is given the program; and this one leads, or no more.
    fn follow(s: *Serve) !void {
        const k = s.cluster.?;
        var arena: std.heap.ArenaAllocator = .init(gpa);
        defer arena.deinit();
        const a = arena.allocator();
        while (true) {
            _ = arena.reset(.{ .retain_with_limit = 1 << 20 });
            if (s.mends) try s.mend();
            const x = k.copies.?;
            const now_ = x.now();
            if (s.leading and (now_.role != .leader or now_.first != s.led)) s.yield();
            if (k.lacks.load(.acquire)) {
                s.end();
                try k.refetch();
                if (k.runs.load(.acquire)) try s.startNext() else {
                    try k.keepsFrom();
                    s.seen = k.given.load(.acquire);
                }
                continue;
            }
            if (!k.runs.load(.acquire)) {
                if (try s.keeps(a, now_.role == .leader)) return;
                continue;
            }
            if (!s.leading and now_.role != .leader and x.keeps.load(.acquire)) {
                s.end();
                try k.keepsFrom();
                s.seen = k.given.load(.acquire);
                say("copies: another runs the program too: {s} only keeps the journal from now on", .{k.address});
                continue;
            }
            if (!s.leading) {
                const given = k.given.load(.acquire);
                const some = try x.after(a, given, 1000);
                if (some.len > 0) {
                    const n = for (some, 0..) |e, i| {
                        if (e.kind == .adopt) break i;
                    } else some.len;
                    if (n > 0) try s.give_(a, given, some[0..n]) else {
                        s.end();
                        if (try k.adopt(some[0].text, given + 1)) try s.startNext() else try k.lacksNext(a);
                    }
                    continue;
                }
                if (now_.role == .leader and given >= now_.first and !k.handing.load(.acquire)) {
                    s.leading = true;
                    s.led = now_.first;
                    s.called.?.journal.?.leads = true;
                    _ = s.call("lead", .{}) catch |e| if (s.mends) continue else return e;
                    if (s.grpc) |g| try g.setup(s.plan.?, true);
                    if (s.mends) continue;
                    k.leads.store(true, .release);
                    say("copies: {s} leads", .{k.address});
                }
            }
            if (s.leading and s.o.group.len > 0) {
                s.ownsNow() catch |e| if (s.mends) continue else return e;
                if (s.forked) divide.at_("agreed", k.address);
                s.forked = false;
            } else if (k.leader().len > 0 and !eql(u8, k.leader(), k.address)) s.forked = false;
            if (k.mayDrop()) |n| {
                // (what the log doesn't have is to be in the journal, on disk)
                const j = s.called.?.journal.?;
                j.settle() catch continue;
                _ = try j.r.tell("settle", "", "");
                try x.drop(n);
            }
            if (s.leading or k.copies.?.now().agreed <= k.given.load(.acquire)) return;
        }
    }

    // The program doesn't run here: this copy only has what comes. Is there nothing else to do now?
    fn keeps(s: *Serve, a: Allocator, leads: bool) !bool {
        const k = s.cluster.?;
        const x = k.copies.?;
        const some = try x.after(a, s.seen, 1000);
        for (some, 0..) |e, i| if (e.kind == .adopt) {
            // (the journal is another from there on)
            s.seen += i + 1;
            if (!try k.adopt(e.text, s.seen)) try k.lacksNext(a);
            return false;
        };
        try k.adds(a, some);
        s.seen += some.len;
        if (some.len > 0) return false;
        if (x.keeps.load(.acquire)) {
            if (!leads) {
                if (k.mayRefresh()) {
                    k.refresh() catch |e| say("copies: the journal's files didn't come: {s}", .{files.why(e)});
                    s.seen = k.given.load(.acquire);
                    return false;
                }
                return true;
            }
            // (it has what the others lack, or none of them is there)
            const until = h2.clock() + 1500;
            while (h2.clock() < until) : (pause(20)) {
                if (x.now().role != .leader) return true;
                if (try k.otherLeads()) pause(50);
            }
            say("copies: no other copy can lead: {s} starts the program", .{k.address});
        } else say("copies: {s} is to run the program", .{k.address});
        if (s.grpc) |g| g.calls = try @import("calls.zig").CallLog.read(s.o.journal, &s.why);
        try k.runs_();
        try s.start();
        k.runs.store(true, .release);
        return false;
    }

    // Entries after `from`: the lines go to the program together, but for calls that are over between them.
    fn give_(s: *Serve, a: Allocator, from: u64, some: []const @import("copies.zig").Entry) !void {
        var lines: std.ArrayList([]const u8) = .empty;
        for (some, 0..) |e, i| switch (e.kind) {
            .line => {
                if (try divide.Split.of(a, e.text)) |x| {
                    if (lines.items.len > 0) _ = try s.call("follow", .{lines.items});
                    lines.clearRetainingCapacity();
                    if (try s.parts(a, from + i + 1, x)) return;
                    continue;
                }
                if (starts(u8, e.text, divide.OWNS)) s.owned = try s.a.dupe(u8, e.text);
                try lines.append(a, e.text);
                if (s.grpc) |g| if (g.told_over.items.len > 0) {
                    _ = try s.call("follow", .{lines.items});
                    lines.clearRetainingCapacity();
                    g.follows(a, null);
                };
            },
            .sent => try lines.append(a, try with(a, ".sent ", e.text)),
            .over => if (s.grpc) |g| {
                if (lines.items.len > 0) _ = try s.call("follow", .{lines.items});
                lines.clearRetainingCapacity();
                g.follows(a, e.text);
            },
            .check => {
                if (lines.items.len > 0) _ = try s.call("follow", .{lines.items});
                lines.clearRetainingCapacity();
                s.afterwards();
                if (!try s.checks.same(a, e.text)) return s.failed("the state of {s} isn't that of the copy that leads, though they had the same lines: it takes no part any more. Remove its {s}, and it gets the others' (if it differs again, the program may not be the same everywhere)", .{ s.cluster.?.address, s.cluster.?.dir });
            },
            else => {},
        };
        if (lines.items.len > 0) _ = try s.call("follow", .{lines.items});
        s.cluster.?.given.store(from + some.len, .release);
        if (s.cluster.?.shadows()) divide.at_("follows", s.cluster.?.address);
    }

    // The next line, entry n, divides the group. Is this one the new half from there on? What comes after it isn't its then.
    fn parts(s: *Serve, a: Allocator, n: u64, x: divide.Split) !bool {
        const k = s.cluster.?;
        const mine = k.shadows() and x.new == k.o.group;
        if (mine) divide.at_("told", k.address);
        var y = x;
        y.mine = @intFromBool(mine);
        _ = try s.call("follow", .{&[_][]const u8{try y.text(a, divide.LINE, y.mine)}});
        s.afterwards();
        try s.halved(&y);
        if (!mine) return false;
        const j = s.called.?.journal.?;
        try j.settle();
        _ = try j.r.tell("settle", "", "");
        k.divided(n, j.size) catch |e| return if (e == error.Failed) s.failed("{s}", .{k.why}) else e;
        s.forked = true;
        say("group {d} is the other half of what it followed", .{x.new});
        return true;
    }

    fn yield(s: *Serve) void {
        const k = s.cluster.?;
        k.leads.store(false, .release);
        s.leading = false;
        if (s.called) |x| if (x.journal) |j| {
            j.leads = false;
        };
        if (s.grpc) |g| g.yield();
        say("copies: {s} doesn't lead any more", .{k.address});
    }

    fn start(s: *Serve) !void {
        try s.begin(try s.prepare(.recorded));
        try s.attach();
        if (s.grpc) |g| try g.setup(s.plan.?, false);
    }

    // Has serve.ray start the program.
    fn begin(s: *Serve, config: Config) !void {
        if (s.readers == null and s.o.readers > 0) {
            s.readers = Readers.start(if (native) "" else s.shared.tools.root, s.o.readers, &s.signer, s.fixed, s.asked.site, askProgram) catch |e| return if (e == error.Failed) s.failed("--readers can't be started", .{}) else e;
        }
        s.owned_of = "";
        s.ran = "";
        s.conf = try std.fmt.allocPrint(s.a, "{f}", .{std.json.fmt(config, .{ .emit_strings_as_arrays = false })});
        if (s.readers) |r| r.starts_();
        _ = try s.call("start", .{config});
        s.ran = try s.runsNow();
        if (s.readers) |r| {
            s.afterwards();
            try r.started(s.conf);
        }
    }

    // (another copy's journal can be there before the program is started from it)
    fn runsNow(s: *Serve) ![]const u8 {
        return if (s.o.journal.len == 0) "" else std.mem.trim(u8, files.read(s.a, try with(s.a, s.o.journal, ".releases/current")) catch "", " \n");
    }

    fn mend(s: *Serve) !void {
        s.mends = false;
        if (s.leading) s.yield();
        s.end();
        say("copies: {s}'s program had events that the copies hadn't agreed on: it was started again without that", .{s.cluster.?.address});
        try s.start();
    }

    // What another copy passed on.
    fn pageOf(w: *clusters.Work, a: Allocator, r: *const web.Request) anyerror!?web.Answer {
        const s = atWork(w);
        if (r.method.len == 3 and !s.cluster.?.current(a)) return null;
        return s.answerHere(a, r);
    }

    fn answerAmong(s: *Serve, k: *Cluster, a: Allocator, r: *const web.Request) !web.Answer {
        const asks = reads(r);
        while (true) {
            if (if (asks) k.current(a) else k.takes()) if (try s.answerHere(a, r)) |x| return x;
            if (try k.pass(a, r)) |x| return x;
        }
    }

    // ---- raisin build --serve

    // Everything is checked as at a server's start, and then what serve.ray
    // derives from the program is compiled.
    fn make(s: *Serve, output: []const u8) !i32 {
        const a = s.a;
        const o = &s.o;
        if (o.templates.len == 0) o.templates = std.fs.path.dirname(o.program) orelse ".";
        s.shared = try .init(a);
        try s.check("not built");
        s.signer = try .init(a, "", &s.why);
        try s.startRay();
        try s.startGrpc(false, true);
        const config = try s.prepare(.given);
        var recording = config;
        recording.releases = if (config.descriptor.len > 0) try a.dupe([]const u8, &.{config.descriptor}) else &.{};
        const derived = try std.json.parseFromSliceLeaky([]const []const u8, a, try s.call("release_args", .{recording}), .{ .allocate = .alloc_always });
        const copy = derived[derived.len - 1];
        var site = sites.Site{ .program = o.program, .templates = o.templates, .descriptor = s.descriptor() };
        try site.add(a, copy, copy);
        for (derived) |x| if (after(x, "--release_with=")) |f| try site.add(a, f, f);
        for ([_][]const u8{ "serve/admin.css", "serve/admin.js" }) |f| try site.add(a, try with(a, sites.OWN, f), try std.fmt.allocPrint(a, "{s}/{s}", .{ s.shared.tools.root, f }));
        return command.compileNative(a, &s.shared.tools, copy, o.compiler.items, o.templates, o.mode, site, output) catch |e| if (e == error.Failed) s.failed("{s}", .{s.shared.tools.why}) else e;
    }

    // ---- what is run beside a server

    // Is the journal that of a server whose events are in groups?
    fn inGroups(a: Allocator, journal: []const u8) !bool {
        return files.exists(try with(a, journal, ".groups")) or files.exists(try with(a, journal, ".servers.copies"));
    }

    // A backup, a restore, or a rollback.
    fn runBeside(s: *Serve) !i32 {
        const a = s.a;
        const o = &s.o;
        const checks = o.backup.items.len > 0 and after(o.backup.items[0], "--backup=check:") != null;
        const given = o.journal.len > 0;
        s.shared = try .init(a);
        o.journal = if (o.program.len > 0) try journalOf(s.a, &s.o) else if (eql(u8, o.journal, "none")) "" else o.journal;
        if (o.journal.len == 0 and !checks) {
            say("{s} needs the program, or --journal=FILE", .{if (o.backup.items.len > 0) "--backup and --restore" else "--rollback"});
            return 2;
        }
        if (o.backup.items.len > 0 and !checks and try inGroups(a, o.journal)) return s.failed("the events of {s} are in groups, and each group is backed up by itself: --journal={s}.group1 and so on, without the program", .{ o.journal, o.journal });
        var argv: std.ArrayList([]const u8) = .empty;
        if (o.journal.len > 0 and (given or !checks)) try argv.append(a, try with(a, "--journal=", o.journal));
        try argv.appendSlice(a, o.backup.items);
        if (o.rollback.len > 0) {
            try argv.append(a, o.rollback);
            // (a server that runs does it, without a stop)
            const only_says = eql(u8, o.rollback, "--rollback=check");
            if (o.backup.items.len == 0 and (!only_says or try inGroups(a, o.journal))) if (try live.ask(a, o.journal, o.rollback)) |status| return status;
            if (try inGroups(a, o.journal)) return s.failed("no server runs on {s}: its groups are rolled back while it runs", .{o.journal});
            if (files.exists(try with(a, o.journal, ".copies"))) {
                if (!only_says) return s.failed("{s} is one copy of several, which are rolled back together, while they run: start them first", .{o.journal});
                try argv.append(a, "--copy");
            }
        }
        return s.raisinTo(argv.items, null, null);
    }

    fn askUpgrade(s: *Serve) !i32 {
        const a = s.a;
        const o = &s.o;
        const may = [_][]const u8{ "--upgrade", "--journal", "--templates", "--descriptor_set", "--release", "--mode", "--replay" };
        for (o.given.items) |x| for (may) |y| {
            if (eql(u8, x, y)) break;
        } else {
            say("{s} can't change while the server runs: restart it for that (--upgrade takes --templates, --descriptor_set, --mode, --replay and --release)", .{x});
            return 2;
        };
        o.journal = try journalOf(s.a, &s.o);
        if (o.journal.len == 0) {
            say("--upgrade needs the new program, and a journal", .{});
            return 2;
        }
        const asked = live.Upgrade{
            .program = if (native) try std.process.executablePathAlloc(files.io, a) else o.program,
            .templates = if (o.templates.len > 0) o.templates else std.fs.path.dirname(o.program) orelse ".",
            .descriptor = s.descriptor(),
            .release = o.release,
            .dir = try files.resolve(a, "."),
            .mode = o.mode,
            .replay = o.replay,
            .check = o.upgrade == .check,
            .native = native,
        };
        return try live.ask(a, o.journal, try std.fmt.allocPrint(a, "--upgrade {f}", .{std.json.fmt(asked, .{})})) orelse {
            if (files.exists(try with(a, o.journal, ".copies"))) {
                say("{s} is one copy of several, which are upgraded together, while they run: start them first", .{o.journal});
            } else say("no server runs on {s}: start it with the new program", .{o.journal});
            return 1;
        };
    }

    fn descriptor(s: *const Serve) []const u8 {
        for (s.o.compiler.items) |x| if (after(x, "--descriptor_set=")) |d| return d;
        return "";
    }

    // Checks the program that is to take the place of the one served, and
    // has it do so (release/upgrade.ray): fd 3 and standard input are the server's.
    fn makeUpgrade(s: *Serve) !i32 {
        const a = s.a;
        const o = &s.o;
        s.shared = try .init(a);
        try o.run.appendSlice(a, &.{ try with(a, "--journal=", o.journal), "--savestate" });
        if (!native) try o.run.append(a, try with(a, "--forms=", o.templates));
        try s.check("not upgraded");
        s.signer = try .init(a, "", &s.why);
        try s.startRay();
        try s.startGrpc(false, true);
        const config = try s.prepare(.given);
        const derived = try std.json.parseFromSliceLeaky([]const []const u8, a, try s.call("release_args", .{config}), .{ .allocate = .alloc_always });
        const more = if (native) &.{"--releases"} else derived;
        return s.raisinTo(try std.mem.concat(a, []const u8, &.{ &.{ switch (o.upgrade) {
            .make_check => "--upgrade=check",
            .make_key => "--upgrade=key",
            else => "--upgrade",
        }, "--live" }, o.more.items, config.run[2..], more }), null, null);
    }

    // ---- its start

    fn run(s: *Serve) !i32 {
        const a = s.a;
        const o = &s.o;
        if (o.templates.len == 0) o.templates = std.fs.path.dirname(o.program) orelse ".";
        if (!native) if (try s.nativeOne()) |x| return s.over(x);
        const several = !o.alone and !o.play and try clusters.several(a, o.among, try where(a, o), &s.why);
        if (o.now.len > 0) s.fixed = seconds(o.now);
        s.shared = try .init(a);
        const given = o.journal.len > 0;
        var uncalled = false; // are calls to other systems off?
        o.journal = try journalOf(s.a, &s.o);
        if (o.play and o.journal.len > 0) {
            // (the journal of a real server isn't touched: journal/copy.ray)
            var argv: std.ArrayList([]const u8) = .empty;
            try argv.appendSlice(a, &.{ try with(a, "--journal=", o.journal), "--mode=play", "--play_on" });
            if (o.fresh) try argv.append(a, "--fresh");
            const out = try s.raisin(argv.items) orelse return 1;
            const on = std.json.parseFromSliceLeaky(struct { path: []const u8, copy: bool = false }, a, out, .{ .ignore_unknown_fields = true }) catch return 1;
            o.journal = on.path;
            uncalled = on.copy and !o.calls;
        } else if (o.fresh) return s.failed("--fresh is for --mode=play with a --journal", .{});
        if (o.journal.len > 0) {
            if (files.exists(try with(a, o.journal, ".groups")))
                return s.failed("the events of {s} are in groups: start it with the same --independent-by (--journal=none runs the program without them)", .{o.journal});
            if (!given and !try begun(a, o.journal)) say("the events are kept in {s} (--journal=none: nowhere)", .{o.journal});
            try s.lock(try with(a, o.journal, ".lock"));
            // (a change of its files that was cut short is finished before
            // anything reads them: system/files.ray)
            if (files.exists(try with(a, o.journal, ".change"))) _ = try s.raisin(&.{ try with(a, "--journal=", o.journal), "--copy", "--finish" }) orelse return 1;
            try o.run.appendSlice(a, &.{ try with(a, "--journal=", o.journal), "--savestate" }); // (a restart needn't replay it all)
        }
        if (!native) try o.run.append(a, try with(a, "--forms=", o.templates));
        try s.check("not serving");
        if (several) {
            if (o.journal.len == 0) return s.failed("several servers need a journal", .{});
            if (o.group.len == 0) if (try rooms.fullAt(a, o.journal)) |why| return s.failed("{s}", .{why});
            if (files.env(AGAIN) != null) o.among.backups = null; // (it was asked for)
            s.cluster = Cluster.enter(gpa, o.among, try where(a, o), o.journal, if (native) "" else s.shared.tools.root, &s.clustered, &s.why) catch |e| return e;
            s.shared.among = true;
            if (o.secret.len > 0) return s.failed("--secret isn't for several servers: the secret is in their {s}", .{s.cluster.?.file.path});
            o.secret = s.cluster.?.secret;
        } else if (!o.play and files.exists(try with(a, o.journal, ".copies")))
            return s.failed("{s} was one of several copies of a server, which may have gone on without it: give --join, or the servers' {s}, to have it take part. To go on with this one alone, remove {s}.copies", .{ o.journal, clusters.FILE, o.journal });
        // (one next to the journal, so that sessions outlast a restart, as the data does)
        if (o.secret.len == 0 and o.journal.len > 0) o.secret = try with(a, o.journal, ".secret");
        s.signer = try .init(a, o.secret, &s.why);
        try s.startRay();
        try s.startGrpc(uncalled, false);
        if (s.cluster) |k| if (s.grpc) |g| {
            g.passer = try .start(k, g);
        };
        // (an address in use is found before the program starts)
        const again_ = if (files.env(AGAIN)) |x| std.json.parseFromSliceLeaky(Again, a, x, .{}) catch Again{} else Again{};
        for ([_]?On.At{ again_.addr, again_.grpc }) |y| if (y) |z| {
            _ = c.fcntl(z.fd, c.F.SETFD, @as(c_int, c.FD_CLOEXEC));
        };
        const on_addr = if (o.on) |x| x.addr else again_.addr;
        const on_grpc = if (o.on) |x| x.grpc else again_.grpc;
        var grpc_name: []const u8 = "";
        var server: ?web.Server = if (eql(u8, o.addr, "none")) null else if (on_addr) |x| .has(x.fd, x.name, &s.handler) else try .listen(a, o.addr, &s.handler, &s.why);
        if (native) if (server) |*x| {
            x.bell = try .init();
        };
        if (o.grpc.len > 0) {
            var called: web.Server = if (on_grpc) |x| .has(x.fd, x.name, &s.handler) else try .listen(a, o.grpc, &s.handler, &s.why);
            s.grpc.?.server = .{ .fd = called.fd, .handler = &s.grpc.?.handler, .bell = try .init() };
            s.grpc_at = .{ .fd = called.fd, .name = called.name };
            grpc_name = if (starts(u8, called.name, "unix:")) called.name else std.mem.trimEnd(u8, called.name["http://".len..], "/");
            called = undefined;
        }
        if (o.group.len > 0) {
            (try std.Thread.spawn(.{ .stack_size = 1 << 20 }, load.Meter.tells, .{&s.meter})).detach();
        } else if (o.journal.len > 0 and !o.play) s.ledger = try .start(o.journal, s, runsHere, &s.meter);
        if (o.journal.len > 0) {
            const room = try Room.init(o.journal, if (o.group.len > 0) .group else .alone);
            s.room = room;
            if (s.cluster) |k| if (o.group.len == 0) {
                s.keeper = .{ .k = k, .room = room, .program = try where(a, o), .ends = fullDisk };
                try s.keeper.start();
            };
            if (s.cluster == null or o.group.len > 0) {
                room.look(say);
                (try std.Thread.spawn(.{}, watchRoom, .{room})).detach();
            }
        }
        const guest = s.cluster != null and s.cluster.?.isGuest();
        if (guest) {
            try s.watch();
            if (s.grpc) |g| g.health.knows(&.{}, false);
            try s.serves(&server, grpc_name);
            try s.cluster.?.waits();
            if (s.grpc) |g| g.calls = try @import("calls.zig").CallLog.read(o.journal, &s.why);
        }
        const follows = s.cluster != null and s.cluster.?.follows(o.journal);
        if (follows) try s.sayOther();
        const config = try s.prepare(if (follows) .recorded else .either);
        const keeps_ = if (s.cluster) |k| k.copies.?.keeps.load(.acquire) else false;
        if (keeps_) {
            s.conf = try std.fmt.allocPrint(s.a, "{f}", .{std.json.fmt(config, .{ .emit_strings_as_arrays = false })});
            s.ran = try s.runsNow();
            try s.cluster.?.keepsFrom();
            s.seen = s.cluster.?.given.load(.acquire);
            if (s.grpc) |g| g.health.knows(try g.services(a), true);
        } else {
            if (s.cluster) |k| try k.runs_();
            try s.begin(config);
            try s.attach();
            if (s.grpc) |g| try g.setup(s.plan.?, true);
        }
        if (!guest) try s.watch();
        if (s.cluster) |k| {
            k.takesPart(!keeps_);
            changed(&s.clustered);
        }
        _ = try std.Thread.spawn(.{}, tick, .{s});
        if (o.group.len > 0) {
            if (s.grpc) |g| {
                if (g.server) |*x| x.ordered = true;
                var all: std.ArrayList(u8) = .empty;
                for (try g.services(a)) |x| try all.print(a, " {s}", .{x});
                std.debug.print("{s}{s}\n", .{ std.mem.trimEnd(u8, groups.SERVES, " "), all.items });
            }
            s.is_up.store(true, .release);
        }
        if (!guest) try s.serves(&server, grpc_name);
        // (a rollback, or an upgrade, may be asked for while the program is served)
        if (o.journal.len > 0) s.switches = live.Listener.start(a, o.journal, &s.switcher) catch |e| blk: {
            say("warning: --rollback will need the server stopped: {s}", .{files.why(e)});
            break :blk null;
        };
        if (o.on) |on| if (on.to) |fd| live.toldBy(a, fd, on.held_at, on.status);
        if (command.warm == null) s.shared.tools.rests(); // (else they are another process's too)
        files.unread();
        const status = @max(s.work(), @intFromBool(s.is_full));
        if (s.ledger) |l| l.close() else s.meter.say();
        if (s.switches) |l| l.close();
        s.end();
        if (s.cluster) |k| k.copies.?.stop();
        return status;
    }

    // The program that runs here, for the ledger.
    fn runsHere(owner: *anyopaque, a: Allocator) anyerror![]const load.Here {
        const s: *Serve = @ptrCast(@alignCast(owner));
        if (s.cluster) |k| if (k.isGuest()) return &.{};
        const out = try a.alloc(load.Here, 1);
        out[0] = .{ .number = 1, .leads = if (s.cluster) |k| k.takes() else true, .pid = c.getpid(), .journal = s.o.journal };
        return out;
    }

    fn noted_(w: *clusters.Work, a: Allocator) anyerror![]const u8 {
        return if (atWork(w).ledger) |l| l.all(a) else "[]";
    }

    fn serves(s: *Serve, server: *?web.Server, grpc_name: []const u8) !void {
        if (s.grpc) |g| if (g.server) |*x| {
            say("grpc://{s}", .{grpc_name});
            _ = try std.Thread.spawn(.{}, h2.Server.work, .{x});
        };
        if (server.*) |*w| {
            s.server = w;
            say("{s}", .{w.name});
            _ = try std.Thread.spawn(.{}, web.Server.work, .{w});
        }
    }

    // The program is checked as it is written, for the errors to name it;
    // what serve.ray derives from it is checked again when it is run.
    fn check(s: *Serve, what: []const u8) !void {
        const o = &s.o;
        if (native) return; // (it was, when it was built)
        if (!files.exists(o.program)) return s.failed("{s}: there is no {s}", .{ what, o.program });
        const t = &s.shared.tools;
        const forms = t.formOptions(o.templates) catch |e| return s.failed("--templates={s}: {s}", .{ o.templates, files.why(e) });
        const checked = t.check(o.program, o.compiler.items, forms) catch |e| return if (e == error.Failed) s.failed("{s}", .{t.why}) else e;
        files.put(2, checked.text);
        if (checked.status != .fine) return s.failed("{s}: {s}", .{ what, if (checked.status == .errors) "the program has type errors" else "the type checker failed" });
    }

    fn startRay(s: *Serve) !void {
        const t = &s.shared.tools;
        if (!native) {
            s.values = .{ .engine = t.engine };
            s.asked.values = &s.values;
        }
        s.ray = Raisin.startWith(t, "serve", &s.disk, &s.asked) catch |e| return if (e == error.Failed) s.failed("{s}", .{t.why}) else e;
    }

    // Has this server be the only one with its journal, for as long as it runs.
    fn lock(s: *Serve, path: []const u8) !void {
        if (s.o.on) |on| {
            s.locked = on.lock;
            _ = c.fcntl(on.lock, c.F.SETFD, @as(c_int, c.FD_CLOEXEC));
        } else s.locked = try lockFile(s.a, path, &s.why);
    }

    // Runs raisin with args; what it says, or null if it fails, having said why.
    fn raisin(s: *Serve, args: []const []const u8) !?[]const u8 {
        var out: std.ArrayList(u8) = .empty;
        return if (try s.raisinTo(args, &out, null) == 0) out.items else null;
    }

    fn raisinTo(s: *Serve, args: []const []const u8, out: ?*std.ArrayList(u8), called: ?*?*command.Called) !i32 {
        const argv = try s.a.alloc([:0]const u8, args.len);
        for (argv, args) |*to, x| to.* = try s.a.dupeSentinel(u8, x, 0);
        var cmd = command.Command{ .a = s.a, .shared = &s.shared, .called = called, .out = out };
        if (!native and called != null) cmd.reader = .{ .module = s.ray.own, .values = &s.values };
        return cmd.run(argv) catch |e| {
            files.put(2, if (e == error.Failed) cmd.why else try std.fmt.allocPrint(s.a, "raisin: {s}\n", .{files.why(e)}));
            return 1;
        };
    }

    // serve.ray's start() takes it.
    const Config = struct {
        id: []const u8,
        program: []const u8,
        templates: []const u8,
        descriptor: []const u8,
        data: []const u8,
        journal: []const u8,
        run: []const []const u8,
        options: []const []const u8,
        releases: ?[]const []const u8,
        keys: []const u8 = "", // K/N: (of a group)
        divided: bool = false, // is it one half of such a group?
        extra: []const Value = &.{},
        feed: []const Value = &.{}, // the variables to follow
        lazy: []const Value = &.{}, // ... while no page is asked for
        @"resume": bool = false,
        follows: bool = false, // (one of several copies)
        tells: bool = false,
        proposes: bool = false,
    };

    // What serves the program: the one given; or the journal's current release,
    // from the files recorded: either, if a rollback began that, and the program is still
    // the one that was rolled back (unless --release says to serve it).
    fn prepare(s: *Serve, which: enum { given, either, recorded }) !Config {
        const a = s.a;
        const o = &s.o;
        const site = Site{ .program = o.program, .templates = o.templates, .descriptor = s.descriptor() };
        // (serve.ray finds its own files by the second word)
        const own = [_][]const u8{ "raisin", if (native) sites.HOST else try with(a, s.shared.tools.root, "/host/zig") };
        const recording = o.journal.len > 0;
        var x = Config{
            .id = try std.fmt.allocPrint(a, "{x}", .{@as(u64, @intCast(files.now()))}),
            .program = o.program,
            .templates = o.templates,
            .descriptor = site.descriptor,
            .data = if (s.asked.site) |y| try y.data(a) else o.templates,
            .journal = o.journal,
            .run = try std.mem.concat(a, []const u8, &.{ &own, o.run.items }),
            .options = o.run.items,
            .releases = if (!recording) null else if (site.descriptor.len > 0) try a.dupe([]const u8, &.{site.descriptor}) else &.{},
        };
        x.follows = s.cluster != null;
        x.proposes = x.follows;
        x.tells = x.follows or o.readers > 0;
        x.keys = o.group;
        if (o.group.len > 0 and s.cluster != null) {
            const f = try divide.scan(a, o.journal);
            s.epoch = @max(s.epoch, o.epoch, f.epoch);
            s.owned = f.owned;
            s.cluster.?.epoch.store(s.epoch, .release);
            x.divided = s.epoch > 0;
        }
        if (!recording) {
            _ = try s.planned(&x, which == .recorded);
            return x;
        }
        if (native) {
            // (a release has what it is served from in its program)
            x.@"resume" = which != .given and try s.current(which == .recorded, s.listens());
            if (x.@"resume") x.run = try std.mem.concat(a, []const u8, &.{ &own, &.{ try with(a, "--journal=", o.journal), "--savestate" } });
            const more = try s.planned(&x, x.@"resume");
            if (!x.@"resume") x.run = try std.mem.concat(a, []const u8, &.{ x.run, more });
            return x;
        }
        if (which == .recorded or which == .either and !o.release and try s.rolledBack()) {
            const args = if (which == .recorded) try a.dupe([]const u8, &.{ "--which", try with(a, "--journal=", o.journal), "--releases", "--resume" }) else blk: {
                const more = try std.json.parseFromSliceLeaky([]const []const u8, a, try s.call("release_args", .{x}), .{ .allocate = .alloc_always });
                break :blk try std.mem.concat(a, []const u8, &.{ &.{"--which"}, o.run.items, more });
            };
            const out = try s.raisin(args) orelse return s.failed("the release to serve wasn't found", .{});
            const Found = struct { program: ?[]const u8 = null, templates: ?[]const u8 = null, descriptor: ?[]const u8 = null };
            const found = if (out.len > 0) try std.json.parseFromSliceLeaky(Found, a, out, .{ .ignore_unknown_fields = true }) else Found{};
            if (found.program) |program| {
                x.program = program;
                x.templates = found.templates orelse "";
                if (found.descriptor) |d| x.descriptor = d;
                x.@"resume" = true;
                x.run = try std.mem.concat(a, []const u8, &.{ &own, &.{ try with(a, "--journal=", o.journal), "--savestate" } });
                _ = try s.planned(&x, true);
                return x;
            }
            if (which == .recorded) return s.failed("the current release was recorded without what it is served from", .{});
        }
        // (what it is served from is recorded with a release)
        const text = try std.fmt.allocPrint(a, "--release_site={f}", .{std.json.fmt(site, .{})});
        x.run = try std.mem.concat(a, []const u8, &.{ x.run, &.{text}, try s.planned(&x, false) });
        return x;
    }

    // Says so if the program given isn't the one that the copies run, which this one is to run too.
    fn sayOther(s: *Serve) !void {
        var arena: std.heap.ArenaAllocator = .init(gpa);
        defer arena.deinit();
        const a = arena.allocator();
        if (native) {
            const all = try with(a, s.o.journal, ".releases");
            const number = std.mem.trim(u8, files.read(a, try with(a, all, "/current")) catch return, " \n");
            const theirs = files.read(a, try std.fmt.allocPrint(a, "{s}/{s}/program", .{ all, number })) catch "";
            if (eql(u8, theirs, try files.read(a, "/proc/self/exe"))) return;
            const journal = if (s.o.group.len > 0) s.o.journal[0..std.mem.lastIndexOf(u8, s.o.journal, ".group").?] else s.o.journal;
            return say("the copies run release {s}, not this program: `{s} --journal={s} --upgrade`, beside one of them, has all go over to it", .{ number, try where(a, &s.o), journal });
        }
        const more = try std.json.parseFromSliceLeaky([]const []const u8, a, try s.call("release_args", .{try s.prepare(.given)}), .{ .allocate = .alloc_always });
        _ = try s.raisin(try std.mem.concat(a, []const u8, &.{ &.{ "--which", "--copy" }, s.o.run.items, more }));
    }

    // The program, if it isn't source but a server itself.
    fn nativeOne(s: *Serve) !?abouts.About {
        const bytes = files.read(s.a, s.o.program) catch return null;
        if (!abouts.isNative(bytes)) return null;
        const x = try abouts.of(s.a, bytes) orelse return s.failed("{s} isn't a program of raisin's", .{s.o.program});
        return if (x.site != null) x else s.failed("{s} is no server: raisin build --serve makes one", .{s.o.program});
    }

    // Has the journal go over from a program that runs in V8, if it does, to that server, and
    // goes on as that.
    fn over(s: *Serve, x: abouts.About) !i32 {
        const a = s.a;
        const o = &s.o;
        s.shared = try .init(a);
        if (o.journal.len == 0) o.journal = try with(a, o.program, ".journal");
        if (!eql(u8, o.journal, "none")) {
            const journal = try with(a, "--journal=", o.journal);
            const number = files.read(a, try with(a, o.journal, ".releases/current")) catch "";
            const in_v8 = try std.fmt.allocPrint(a, "{s}.releases/{s}/program.wasm", .{ o.journal, std.mem.trim(u8, number, " \n") });
            if (files.exists(in_v8)) {
                s.asked.site = &x.site.?;
                try s.lock(try with(a, o.journal, ".lock"));
                try s.startRay();
                if (x.site.?.descriptor.len > 0) try o.compiler.append(a, try with(a, "--descriptor_set=", x.site.?.descriptor));
                try s.startGrpc(false, true);
                var config = Config{ .id = "", .program = x.site.?.program, .templates = x.site.?.templates, .descriptor = x.site.?.descriptor, .data = "", .journal = "", .run = &.{}, .options = &.{}, .releases = null };
                const publishes = try s.planned(&config, false);
                var out: ?[]const u8 = null;
                var cmd = command.Command{ .a = a, .shared = &s.shared, .other = &out };
                const argv = try std.mem.concat(a, []const u8, &.{ &.{ journal, "--releases" }, o.run.items, publishes, &.{o.program} });
                const args = try a.alloc([:0]const u8, argv.len);
                for (args, argv) |*to, y| to.* = try a.dupeSentinel(u8, y, 0);
                const status = cmd.run(args) catch |e| return if (e == error.Failed) s.failed("{s}", .{cmd.why}) else e;
                if (status != 0 or out == null) return status;
                _ = c.close(s.locked);
            }
        }
        const argv = try std.mem.concat(a, []const u8, &.{ &.{ o.program, try with(a, "--journal=", o.journal) }, o.all.items });
        abouts.become(a, try files.read(a, o.program), argv) catch |e| return s.failed("{s} can't be started here: {s}", .{ o.program, files.why(e) });
    }

    // Is this program to be run as the journal's current release? If that is another, and
    // is to run, this process goes on as that.
    // by: what asked for the switch to that.
    fn current(s: *Serve, always: bool, by: ?On) !bool {
        var arena: std.heap.ArenaAllocator = .init(gpa); // (a native program is large)
        defer arena.deinit();
        const a = arena.allocator();
        const o = &s.o;
        if (!always) {
            if (o.@"resume") return true;
            if (o.release or !try s.rolledBack()) return false;
        }
        var other: ?[]const u8 = null;
        var cmd = command.Command{ .a = a, .shared = &s.shared, .other = &other };
        const args = [_][:0]const u8{ "--which", try a.dupeSentinel(u8, try with(a, "--journal=", o.journal), 0), "--releases", "--resume" };
        const status = cmd.run(args[0..if (always) 4 else 3]) catch |e| return if (e == error.Failed) s.failed("{s}", .{cmd.why}) else e;
        if (status != 0) return s.failed("the release to serve wasn't found", .{});
        try s.become(other orelse return always, by);
    }

    // What listens by now, if it does, for what this process may go on as.
    fn listens(s: *Serve) ?On {
        if (s.server == null and s.grpc_at == null) return null;
        return .{
            .addr = if (s.server) |y| .{ .fd = y.fd, .name = y.name } else null,
            .grpc = s.grpc_at,
            .lock = s.locked,
            .to = if (s.over_by) |w| w.to else null,
            .held_at = if (s.over_by) |w| w.held_at orelse 0 else 0,
            .status = if (s.over_by) |w| w.status else 0,
        };
    }

    // Goes on as that program, another release of this one, with the same options.
    fn become(s: *Serve, bytes: []const u8, by: ?On) !noreturn {
        const a = s.a;
        const o = &s.o;
        var argv: std.ArrayList([]const u8) = .empty;
        try argv.appendSlice(a, &.{ o.program, try with(a, "--journal=", o.journal), "--resume", try with(a, AT, try where(a, o)) });
        for (o.all.items) |x| if (!eql(u8, x, "--resume") and !eql(u8, x, "--replay") and !starts(u8, x, AT) and !starts(u8, x, "--journal=") and !starts(u8, x, On.OPTION)) try argv.append(a, x);
        if (by orelse o.on) |on| {
            for ([_]?c.fd_t{ if (on.addr) |y| y.fd else null, if (on.grpc) |y| y.fd else null, on.lock, on.to }) |fd| if (fd) |x| {
                _ = c.fcntl(x, c.F.SETFD, @as(c_int, 0));
            };
            try argv.append(a, try std.fmt.allocPrint(a, "{s}{f}", .{ On.OPTION, std.json.fmt(on, .{}) }));
        } else if (s.locked >= 0) _ = c.close(s.locked);
        if (s.switches) |l| l.close();
        abouts.become(a, bytes, argv.items) catch |e| return s.failed("the release to serve can't be started here: {s}", .{files.why(e)});
    }

    // What the program serves and calls over gRPC (serve/grpc.ray's plan), which is noted in x. The options
    // that say what is sent to other systems, which are recorded with a release.
    fn planned(s: *Serve, x: *Config, recorded: bool) ![]const []const u8 {
        const g = s.grpc orelse return &.{};
        const a = s.a;
        const set = if (s.asked.site) |y| y.read(x.descriptor).? else files.read(a, x.descriptor) catch |e| return s.failed("{s}: {s}", .{ x.descriptor, files.why(e) });
        s.set = set;
        const methods = g.read(a, set) catch |e| return s.failed("{s}: {s}", .{ x.descriptor, if (e == error.Failed) "not a descriptor set" else files.why(e) });
        var targets: std.json.ArrayHashMap([]const u8) = .{};
        for (g.targets) |t| try targets.map.put(a, t.service, t.to.address);
        if (s.o.builds) try targets.map.put(a, "", "?"); // (they are given when it is started)
        const plan = try std.json.parseFromSliceLeaky(Value, a, try s.call("grpc.plan", .{ x.program, methods, targets, x.templates }), .{ .parse_numbers = false, .allocate = .alloc_always });
        const get = struct {
            fn get(p: Value, name: []const u8) []const Value {
                return p.object.get(name).?.array.items;
            }
        }.get;
        if (get(plan, "errors").len > 0) {
            var text: std.ArrayList(u8) = .empty;
            for (get(plan, "errors"), 0..) |e, i| try text.print(a, "{s}grpc: {s}", .{ if (i > 0) "\nraisin: " else "", e.string });
            return s.failed("{s}", .{text.items});
        }
        if (s.o.grpc.len > 0 and get(plan, "served").len == 0 and !recorded)
            return s.failed("--grpc: the program serves no method of the descriptor set's services (it would define <Method>_response)", .{});
        try g.follow(plan);
        s.plan = plan;
        x.extra = get(plan, "extra");
        // (no pages: only what gRPC needs is followed; else that, while no page is asked for)
        if (eql(u8, s.o.addr, "none")) x.feed = get(plan, "feed") else if (get(plan, "served").len > 0 and !x.follows and !x.tells) x.lazy = get(plan, "feed"); // (the copies, and those that make pages, are to hear the same)
        var out: std.ArrayList([]const u8) = .empty;
        for (get(plan, "served")) |m| {
            const name = m.object.get("name").?.string;
            try out.append(a, try std.fmt.allocPrint(a, "--publishes={s}_response:{s}", .{ name, plan.object.get("sent_by").?.object.get(name).?.string }));
        }
        for (get(plan, "called")) |m| try out.append(a, try std.fmt.allocPrint(a, "--publishes={s}_call", .{m.object.get("name").?.string}));
        return out.items;
    }

    // apart: only what is to be known to prepare.
    fn startGrpc(s: *Serve, uncalled: bool, apart: bool) !void {
        const a = s.a;
        const o = &s.o;
        if (o.grpc.len == 0 and o.targets.items.len == 0 and !(o.builds and s.descriptor().len > 0)) return;
        if (s.descriptor().len == 0) return s.failed("--grpc and --grpc_target need --descriptor_set=FILE" ++ (if (native) " when it is built (raisin build --serve)" else "") ++ ", for the services", .{});
        try h2.init();
        const g = try gpa.create(Grpc);
        const targets = try a.alloc(@import("grpc.zig").Target, o.targets.items.len);
        for (targets, o.targets.items) |*t, x| {
            const eq = std.mem.indexOfScalar(u8, x, '=');
            t.* = .{ .service = if (eq) |i| x[0..i] else "", .to = .{ .address = if (eq) |i| x[i + 1 ..] else x, .handler = &g.caller } };
        }
        g.* = .{
            .s = s,
            .targets = targets,
            .timeout = milliseconds(o.timeout).?,
            .uncalled = uncalled,
            .calls = if (apart or o.journal.len == 0) null else try @import("calls.zig").CallLog.read(o.journal, &s.why),
        };
        s.grpc = g;
    }

    const Site = struct { program: []const u8 = "", templates: []const u8 = "", descriptor: []const u8 = "" };

    // Is the journal's current release one that a rollback began (journal/recording.ray)?
    fn rolledBack(s: *Serve) !bool {
        const n = files.read(s.a, try with(s.a, s.o.journal, ".releases/current")) catch return false;
        const path = try std.fmt.allocPrint(s.a, "{s}.releases/{s}/release.json", .{ s.o.journal, std.mem.trim(u8, n, " \n") });
        const x = std.json.parseFromSliceLeaky(struct { rolledBack: Value = .null }, s.a, files.read(s.a, path) catch return false, .{ .ignore_unknown_fields = true }) catch return false;
        return x.rolledBack != .null;
    }

    // ---- the thread of the program

    // Calls serve/main.ray: its value, as JSON; ray.body is there until the next call.
    pub fn call(s: *Serve, name: []const u8, args: anytype) ![]const u8 {
        const began = files.now();
        s.afterwards();
        const got = s.called_(s.ray.call(name, args));
        s.counts(name, args, files.now() - began, got catch "");
        return got;
    }

    // Is that a method whose requests name only the --related-by field?
    fn isRelated(s: *const Serve, method: []const u8) usize {
        var it = std.mem.tokenizeScalar(u8, s.o.related, ',');
        while (it.next()) |x| if (eql(u8, x, method)) return 1;
        return 0;
    }

    fn warm(s: *Serve, a: Allocator) !void {
        s.shared = try .init(a);
        try s.o.run.append(a, try with(a, "--forms=", s.o.templates));
        try s.check("not serving");
        s.signer = try .init(a, "", &s.why);
        try s.startRay();
        try s.startGrpc(false, true);
        try s.begin(try s.prepare(.given));
        defer s.end();
        for ([_]web.Request{
            .{ .method = "GET", .path = "/", .query = "", .headers = &.{}, .body = "" },
            .{ .method = "POST", .path = "/order_request", .query = "next=/", .headers = &.{.{ .name = "Content-Type", .value = "application/x-www-form-urlencoded" }}, .body = "symbol=A&qty=3&price=1.5" },
            .{ .method = "GET", .path = "/edit", .query = "order=1", .headers = &.{}, .body = "" },
        }) |r| {
            const got = try s.call("handle", .{try pageRequest(a, &r, false, "")});
            if ((try std.json.parseFromSliceLeaky(struct { status: u32 }, a, got, .{ .ignore_unknown_fields = true })).status >= 400) return s.failed("{s}: {s}", .{ r.path, s.ray.body });
        }
    }

    // How busy the program is: it was given that, which took so many ns.
    fn counts(s: *Serve, name: []const u8, args: anytype, ns: i64, got: []const u8) void {
        if (args.len == 0) return if (eql(u8, name, "tick") and eql(u8, got, "true")) s.meter.did(1, 0, ns);
        const x = args[0];
        const X = @TypeOf(x);
        if (eql(u8, name, "part")) return s.meter.read(ns);
        if (eql(u8, name, "grpc.reply") or eql(u8, name, "answered")) return s.meter.did(1, 0, ns);
        if (X == []const u8) {
            if (eql(u8, name, "grpc.request")) s.meter.did(1, s.isRelated(x), ns);
        } else if (X == []proto.Pair) {
            var n: usize = 0;
            for (x) |r| n += s.isRelated(r[0]);
            s.meter.did(x.len, n, ns);
        } else if (X == [][]const u8) {
            var n: usize = 0;
            for (x) |l| n += @intFromBool(!starts(u8, l, ".sent "));
            s.meter.did(n, 0, ns);
        } else if (X == Page) {
            if (reads(x)) s.meter.read(ns) else s.meter.did(1, 0, ns);
        }
    }

    /// The same of two texts, of which the first has no tab.
    pub fn tell(s: *Serve, name: []const u8, one: []const u8, two: []const u8) ![]const u8 {
        const began = files.now();
        s.afterwards();
        const got = s.called_(s.ray.tell(name, one, two));
        s.meter.did(1, s.isRelated(one), files.now() - began); // (grpc.now)
        return got;
    }

    // What the last call left to do, now that its answer is out.
    fn afterwards(s: *Serve) void {
        s.ray.rest() catch |e| say("{s}", .{if (e == error.Failed) s.ray.why else files.why(e)});
        if (s.readers) |r| r.owes(false);
    }

    fn called_(s: *Serve, answer_: anyerror![]const u8) ![]const u8 {
        const got = answer_ catch |e| return if (e == error.Failed) s.failed("{s}", .{s.ray.why}) else e;
        const body = s.ray.body;
        // (what was printed is told once the answer is out)
        if (s.readers) |r| if (s.ray.later) r.owes(true);
        if (!s.settled()) return s.failed("{s}", .{if (s.mends) "this copy leads no more" else "the program has ended: its journal can't be written"});
        s.ray.body = body;
        return got;
    }

    fn work(s: *Serve) i32 {
        var complained = false;
        while (true) {
            const j = s.next();
            switch (j.kind) {
                .stop => {
                    const status = j.status; // (j is gone once its thread goes on)
                    j.done.set(files.io);
                    return status;
                },
                .agreed => {
                    s.follow() catch |e| {
                        if (e == error.Divided) {
                            say("the group was divided without this copy: it gets what the others have of it", .{});
                            s.cluster.?.forgets();
                            return 0;
                        }
                        say("copies: {s}", .{s.reason(e)});
                        return 1;
                    };
                    continue;
                },
                .pack => {
                    s.follow() catch {};
                    _ = s.settled();
                    if (s.called) |x| s.cluster.?.packs(j.packing, x.journal.?.size) else j.packing.done.set(files.io);
                    continue;
                },
                .spare => {
                    s.end();
                    s.startAgain() catch |e| say("{s}", .{files.why(e)});
                    return 1;
                },
                .hand => {
                    if (s.leading) {
                        if (s.called) |x| x.journal.?.say() catch {};
                        s.yield();
                        if (!s.cluster.?.handOver()) j.elsewhere = true;
                    }
                    j.done.set(files.io);
                    continue;
                },
                .held => {
                    if (s.cluster != null and !s.leading) j.held.refused("this copy of the server leads no more: ask again") else j.held.held() catch return 1;
                    if (s.cluster != null) changed(&s.clustered);
                    continue;
                },
                // (an alarm that is due waits for room)
                .tick => if (s.full() or s.cluster != null and !s.leading) {} else if (s.call("tick", .{})) |due| {
                    complained = false;
                    // (an alarm's update may make calls, and answer requests)
                    if (s.grpc) |g| if (eql(u8, due, "true")) g.after();
                } else |e| {
                    if (!complained) say("{s}", .{s.reason(e)});
                    complained = true;
                },
                .part => s.part(j) catch |e| {
                    j.answer = web.Answer.text(j.a, 500, s.reason(e)) catch .{ .status = 500 };
                },
                .said => j.got = s.saysAt(j) catch null,
                .divides, .divide => s.halve(j) catch |e| {
                    j.halves.why = s.reason(e);
                    if (s.mends) j.elsewhere = true;
                },
                .grpc => {
                    s.grpc.?.work();
                    s.afterwards();
                    if (s.mends) changed(&s.clustered);
                    continue;
                },
                .page, .answered => if (s.cluster != null and !s.leading and (j.kind == .answered or !reads(j.request))) {
                    j.elsewhere = true;
                } else if (j.kind == .page and s.isStale(j.epoch)) {
                    j.answer = stale();
                } else if (j.kind == .page and s.full() and !reads(j.request)) {
                    j.answer = web.Answer.text(j.a, 503, "the disk is nearly full") catch .{ .status = 503 };
                    j.answer.headers = &.{ .{ .name = "Content-Type", .value = "text/plain; charset=utf-8" }, .{ .name = "Retry-After", .value = "10" } };
                } else if (s.page(j)) |_| {
                    if (s.grpc) |g| if (j.kind == .page and !reads(j.request)) g.after(); // (a post may do the same)
                } else |e| if (s.mends) {
                    j.answer = Cluster.unavailable(j.a, "this copy of the server leads no more: it may have taken this, or not") catch .{ .status = 503 };
                } else {
                    const why = s.reason(e);
                    files.put(2, why);
                    files.put(2, "\n");
                    j.answer = web.Answer.text(j.a, 500, why) catch .{ .status = 500 };
                },
            }
            if (j.kind == .tick) if (s.grpc) |g| g.look();
            if (j.kind == .tick and s.leading) if (s.called) |x| x.journal.?.say() catch {};
            const mends = s.mends;
            j.done.set(files.io);
            if (s.readers != null) s.afterwards();
            if (mends) changed(&s.clustered);
        }
    }

    pub fn full(s: *const Serve) bool {
        return if (s.room) |r| r.full() else false;
    }

    // Does it only ask for what there is? (The admin's pages note what they do.)
    pub fn reads(r: anytype) bool {
        return (eql(u8, r.method, "GET") or eql(u8, r.method, "HEAD")) and !eql(u8, r.path, "/admin") and !starts(u8, r.path, "/admin/");
    }

    pub fn reason(s: *Serve, e: anyerror) []const u8 {
        return if (e == error.Failed) std.mem.trim(u8, s.why, " \n") else files.why(e);
    }

    fn page(s: *Serve, j: *Job) !void {
        const got = try if (j.kind == .page) s.call("handle", .{j.request}) else s.call("answered", .{ j.question, j.said });
        var asks: []const u8 = "";
        if (try pages.answerOf(j.a, got, s.ray.body, &asks)) |x| j.answer = x else j.asks = asks;
    }

    // ---- for those that make pages on other threads, or in front of groups

    fn askProgram(r: *Readers, a: Allocator, line: []const u8, at: Readers.Moment) ?[]const u8 {
        const s = readersOf.?;
        std.debug.assert(s.readers == r);
        var j = Job{ .kind = .said, .a = a, .text = line, .moment = at };
        s.do(&j) catch return null;
        return j.got;
    }

    var readersOf: ?*Serve = null;

    fn saysAt(s: *Serve, j: *Job) !?[]const u8 {
        if (s.cluster != null and !s.leading) return null;
        s.afterwards();
        if (!std.meta.eql(s.readers.?.moment(), j.moment)) return null;
        _ = try s.call("said", .{j.text});
        return try j.a.dupe(u8, s.ray.body);
    }

    const Want = struct { []const []const u8, []const []const u8 }; // relations, and components that are asked

    // What the server in front of the groups needs of this one (groups.zig): the moment, and then what
    // main.ray's part gives.
    fn part(s: *Serve, j: *Job) !void {
        if (s.cluster != null and !s.leading) {
            j.elsewhere = true;
            return;
        }
        if (s.isStale(j.epoch)) {
            j.answer = stale();
            return;
        }
        s.afterwards();
        const want = try std.json.parseFromSliceLeaky(Want, j.a, j.text, .{});
        const events = try s.call("part", want);
        const at: Readers.Moment = if (s.readers) |r| r.moment() else .{ .at = try std.fmt.parseInt(u64, events, 10) };
        j.answer = .{ .body = try s.partOf(j.a, at, s.ray.body) };
    }

    fn partOf(s: *Serve, a: Allocator, at: Readers.Moment, body: []const u8) ![]const u8 {
        return std.fmt.allocPrint(a, "{d} {d} {d}\n{s}", .{ s.began_at, at.run, at.at, body });
    }

    fn epochOf(r: *const web.Request) ?u32 {
        return std.fmt.parseInt(u32, r.header(divide.EPOCH) orelse return null, 10) catch null;
    }

    // Whoever asked is to ask again, once it knows that the group was divided.
    fn stale() web.Answer {
        return .{ .status = 503, .headers = &.{.{ .name = divide.EPOCH, .value = "0" }}, .body = divide.STALE };
    }

    // At the paths of groups.zig's, which only that process asks for.
    fn inside(s: *Serve, a: Allocator, r: *const web.Request) !?web.Answer {
        const what = r.path[groups.INSIDE.len..];
        if (eql(u8, what, "config") or eql(u8, what, "methods") or eql(u8, what, "site")) {
            const ran = try a.dupe(web.Header, &.{.{ .name = groups.RAN, .value = try a.dupe(u8, s.ran) }});
            if (what[0] == 's') return .{ .headers = ran, .body = if (native) try abouts.endOfSelf(a) orelse "" else "" };
            return .{ .headers = ran, .body = if (what[0] == 'c') try a.dupe(u8, s.conf) else if (s.grpc != null) s.set else "" };
        }
        if (!eql(u8, what, "state")) return try web.Answer.text(a, 404, "there is no such path");
        const want = try std.json.parseFromSliceLeaky(Want, a, r.body, .{});
        for (want[1]) |x| if (!@import("readers.zig").asks(x)) return try web.Answer.text(a, 400, "only a component can be asked");
        if (want[1].len == 0) if (s.readers) |x| if (s.cluster == null or s.cluster.?.takes()) if (try x.call(a, "part", want)) |got| return if (s.isStale(epochOf(r))) stale() else .{ .body = try s.partOf(a, got.at, got.body) };
        var j = Job{ .kind = .part, .a = a, .text = r.body, .epoch = epochOf(r) };
        try s.do(&j);
        return if (j.elsewhere) null else j.answer;
    }

    fn next(s: *Serve) *Job {
        s.mutex.lockUncancelable(files.io);
        defer s.mutex.unlock(files.io);
        // (native) Once there was nothing to do for a while, garbage is collected, if the next collection would
        // take long or is near (engine_native.zig's idle): so that it comes less often while the program is busy.
        if (native and s.jobs.items.len == 0) if (idleWait()) |ms| {
            s.more.waitTimeout(files.io, &s.mutex, .{ .duration = .{ .raw = .fromMilliseconds(ms), .clock = .awake } }) catch {};
            if (s.jobs.items.len == 0) {
                s.mutex.unlock(files.io);
                _ = engines.own.idle();
                s.mutex.lockUncancelable(files.io);
            }
        };
        while (s.jobs.items.len == 0) s.more.waitUncancelable(files.io, &s.mutex);
        const j = s.jobs.orderedRemove(0);
        if (j.kind == .tick) s.ticks = false;
        if (j.kind == .agreed) s.agrees_noted = false;
        return j;
    }

    fn give(s: *Serve, j: *Job) !void {
        s.mutex.lockUncancelable(files.io);
        defer s.mutex.unlock(files.io);
        if (j.kind == .tick) {
            if (s.ticks) return;
            s.ticks = true;
        }
        try s.jobs.append(gpa, j);
        s.more.signal(files.io);
    }

    /// There is something for gRPC to do.
    pub fn look(s: *Serve) void {
        s.give(&s.looks) catch @panic("no memory");
    }

    // Has that thread do it, and waits.
    fn do(s: *Serve, j: *Job) !void {
        try s.give(j);
        j.done.waitUncancelable(files.io);
    }

    // ---- what serve/host.ray asks

    fn of(x: *Raisin.Asked) *Serve {
        return @alignCast(@fieldParentPtr("asked", x));
    }

    fn answerQuestion(x: *Raisin.Asked, a: Allocator, q: []const u8, arg: []const u8) anyerror!?[]const u8 {
        const s = of(x);
        return s.answer(a, q, arg) catch |e| {
            x.why = s.why;
            return e;
        };
    }

    const Question = enum { is_file, list_dir, append_file, spawn, converse, early, told };

    fn answer(s: *Serve, a: Allocator, q: []const u8, arg: []const u8) !?[]const u8 {
        const nl = std.mem.indexOfScalar(u8, arg, '\n') orelse arg.len;
        const first = arg[0..nl];
        const rest = arg[@min(nl + 1, arg.len)..];
        const which = std.meta.stringToEnum(Question, q);
        switch (try pages.general(a, &s.signer, s.fixed, s.asked.site, q, arg)) {
            .said => |x| return x,
            .none => return null,
            .unknown => {},
        }
        switch (which orelse return s.failed("serve/host.ray asked {s}, which raisin serve doesn't answer", .{q})) {
            .is_file, .list_dir => unreachable,
            .append_file => {
                if (!s.settled()) return s.failed("the program has ended", .{});
                try files.add(first, rest);
                return "";
            },
            .spawn => {
                if (s.called != null) return s.failed("spawn: the program is already running", .{});
                var argv: std.ArrayList([]const u8) = .empty;
                var words = std.mem.splitScalar(u8, arg, '\n');
                next: while (words.next()) |w| {
                    // (a native program is what is run, and has its files in it)
                    if (native and argv.items.len >= 2) for ([_][]const u8{ "--forms=", "--release_with=", "--release_site=" }) |y| {
                        if (starts(u8, w, y)) continue :next;
                    } else if (!starts(u8, w, "--")) break;
                    try argv.append(a, w);
                }
                s.how = null;
                const status = try s.raisinTo(argv.items[2..], null, &s.called);
                if (s.called == null) s.how = try std.fmt.allocPrint(s.a, "exit status {d}", .{status});
                return "called";
            },
            .converse => return s.converse(a, first, if (rest.len == 0) null else rest),
            .told => {
                if (s.cluster) |k| if (try s.checks.told(a, arg)) |x| if (s.leading) {
                    _ = k.copies.?.propose(.check, x, false) catch {};
                };
                if (s.readers) |r| try r.said(rest);
                return "";
            },
            .early => {
                if (!s.settled()) return s.failed("the program has ended", .{});
                if (s.readers) |r| r.owes(true);
                try s.grpc.?.early(arg);
                return "";
            },
        }
    }

    // Gives the program lines, and returns what it printed, output and errors
    // in order: up to the line that is until, or fewer lines if they are many;
    // null once it has ended and all was returned.
    fn converse(s: *Serve, a: Allocator, until: []const u8, lines: ?[]const u8) !?[]const u8 {
        const x = s.called orelse return null;
        const p = &x.io.printed;
        if (lines) |all| if (s.how == null) {
            if (p.items.len == 0 and !starts(u8, all, ".sent ")) s.values.clear();
            x.io.due.clearRetainingCapacity();
            x.io.next = 0;
            // (they are there until this returns)
            var it = std.mem.splitScalar(u8, all, '\n');
            while (it.next()) |l| try x.io.due.append(gpa, l);
            const status = try x.program.again();
            if (status != 0) s.ended(status);
        };
        if (p.items.len == 0) return null;
        var to = p.items.len;
        if (to > MANY) if (std.mem.indexOfScalarPos(u8, p.items, MANY, '\n')) |n| {
            to = n + 1;
        };
        const mark = try std.mem.concat(a, u8, &.{ until, "\n" });
        var at: usize = 0;
        while (std.mem.indexOfPos(u8, p.items[0..to], at, mark)) |n| : (at = n + 1) {
            if (n > 0 and p.items[n - 1] != '\n') continue; // (in a line)
            to = n + mark.len;
            break;
        }
        const got = try a.dupe(u8, p.items[0 .. to - @intFromBool(p.items[to - 1] == '\n')]);
        std.mem.copyForwards(u8, p.items, p.items[to..]);
        p.shrinkRetainingCapacity(p.items.len - to);
        if (p.items.len == 0 and p.capacity > 4 * MANY) p.clearAndFree(gpa);
        return got;
    }

    // The program has ended by itself: its journal is closed.
    fn ended(s: *Serve, status: i32) void {
        s.how = std.fmt.allocPrint(s.a, "exit status {d}", .{status}) catch "";
        if (s.grpc) |g| g.health.shutdown();
        if (s.called.?.journal) |j| j.close() catch {};
    }

    /// Is all that the program was given on disk, if it has a journal? If it
    /// can't be, it has ended.
    fn settled(s: *Serve) bool {
        const x = s.called orelse return true;
        if (s.how != null) return true;
        const j = x.journal orelse return true;
        j.settle() catch {
            if (j.lost) {
                // (what it had last may not count)
                s.mends = true;
                s.how = "";
                j.close() catch {};
                return false;
            }
            x.io.printed.appendSlice(gpa, j.link.why) catch {};
            x.io.printed.append(gpa, '\n') catch {};
            say("{s}", .{j.link.why});
            s.ended(3);
            return false;
        };
        return true;
    }

    fn leaves(x: *Raisin.Asked) bool {
        return of(x).settled();
    }

    fn print(_: *Raisin.Asked, text: []const u8) void {
        files.put(1, text);
    }

    // Ends the program, as the end of its input would.
    fn end(s: *Serve) void {
        const x = s.called orelse return;
        s.afterwards(); // (it reads what the program gave)
        if (s.how == null) {
            if (x.journal) |j| j.close() catch |e| say("journal {s}", .{if (e == error.Failed) j.r.why else files.why(e)});
        }
        x.program.close();
        s.called = null;
        s.values.clear();
    }

    // ---- another release in its place (live.zig)

    fn atSwitcher(x: *live.Server) *Serve {
        return @alignCast(@fieldParentPtr("switcher", x));
    }

    fn beginSwitch(x: *live.Server, a: Allocator, what: live.What) anyerror!live.Process {
        const s = atSwitcher(x);
        const o = &s.o;
        const journal = try with(a, "--journal=", o.journal);
        var into: std.ArrayList([]const u8) = .empty;
        if (s.cluster) |k| try into.appendSlice(a, &.{ "--copy", try with(a, "--into=", try k.next(a)) });
        switch (what) {
            .rollback => |r| return .{ .args = try std.mem.concat(a, []const u8, &.{
                if (native) &.{@import("native_main.zig").COMMAND} else &.{},
                &.{ journal, r.option, try std.fmt.allocPrint(a, "--of={d}", .{r.of}) },
                if (eql(u8, r.option, "--rollback=check")) &.{"--copy"} else try std.mem.concat(a, []const u8, &.{ &.{"--live"}, into.items }),
            }) },
            .note => return .{ .args = try std.mem.concat(a, []const u8, &.{ if (native) &.{@import("native_main.zig").COMMAND} else &.{}, &.{ journal, "--copy", "--note" } }) },
            .key => unreachable, // (passes answers it)
            .upgrade => |u| {
                if (u.key.len > 0) if (s.cluster) |k| try into.append(a, try std.fmt.allocPrint(a, "--expect={f}", .{std.json.fmt(.{ .key = u.key, .asked = u.asked, .leads = k.address }, .{})}));
                return s.makes(a, u, if (u.check) MAKE ++ "=check" else MAKE, into.items);
            },
        }
    }

    fn makes(s: *Serve, a: Allocator, u: live.Upgrade, make_: []const u8, more: []const []const u8) !live.Process {
        const o = &s.o;
        const journal = try with(a, "--journal=", o.journal);
        if (u.native != native) return s.failed("{s}", .{if (native) "the server is a native program, and so must the new one be (raisin build --serve), and run with --upgrade itself" else "the server isn't a native program: stop it, and start the new one with `raisin serve PROGRAM`, which has the journal go over to it"});
        const n = try s.named(a, u);
        var argv: std.ArrayList([]const u8) = .empty;
        try argv.appendSlice(a, if (native) &.{ make_, journal } else &.{ "serve", make_, journal, try with(a, "--templates=", n.templates) });
        for (o.run.items) |y| for ([_][]const u8{ "--release", "--replay", "--forms", "--descriptor_set", "--journal", "--savestate", "--mode" }) |z| {
            if (starts(u8, y, z)) break;
        } else try argv.append(a, if (after(y, "--keys=")) |v| try std.fmt.allocPrint(a, "{s}{d}:{s}", .{ groups.GROUP, o.among.group, v }) else y);
        if (!native and n.descriptor.len > 0) try argv.append(a, try with(a, "--descriptor_set=", n.descriptor));
        const mode = if (u.mode.len > 0) u.mode else o.mode;
        if (mode.len > 0) try argv.append(a, try with(a, "--mode=", mode));
        if (o.grpc.len > 0) try argv.append(a, try with(a, "--grpc=", o.grpc));
        for (o.targets.items) |t| try argv.append(a, try with(a, "--grpc_target=", t));
        if (eql(u8, o.addr, "none")) try argv.append(a, "--addr=none");
        if (u.release) try argv.append(a, "--release");
        if (u.replay) try argv.append(a, "--replay");
        for (more) |y| try argv.append(a, try with(a, WITH, y));
        if (!native) try argv.append(a, n.program);
        return .{ .program = if (native) try a.dupe(u8, n.program) else null, .args = argv.items };
    }

    // Has the copy that leads do it, if that isn't this one.
    fn passes(x: *live.Server, a: Allocator, line: []const u8, what: live.What, fd: c.fd_t) anyerror!bool {
        const s = atSwitcher(x);
        errdefer x.why = s.why;
        if (what == .key) {
            live.tell(a, fd, "{s}\n\x000\n", .{try s.keyed(a, what.key)});
            return true;
        }
        const k = s.cluster orelse return false;
        const until = h2.clock() + 10_000;
        const to = while (true) : (pause(20)) {
            if (k.takes()) return false;
            const to = k.leader();
            if (to.len > 0 and !eql(u8, to, k.address)) break to;
            if (h2.clock() > until) return s.failed("no copy of the server leads: ask again once one does", .{});
        };
        const given = if (what == .upgrade and what.upgrade.key.len == 0) try s.keyed(a, what.upgrade) else line;
        const whole = k.passBack(a, to, given, fd) catch |e| return s.failed("{s}, which leads, can't be asked: {s}", .{ to, files.why(e) });
        if (!whole) return s.failed("{s} ended, or can't be reached any more, before it said how it went: the server's page says which version runs", .{to});
        return true;
    }

    // The line that asks another copy of the server for that upgrade: it is to have the same program there.
    fn keyed(s: *Serve, a: Allocator, asked: live.Upgrade) ![]const u8 {
        var u = asked;
        {
            const process = try s.makes(a, u, MAKE ++ "=key", &.{"--copy"});
            const got = try std.process.run(a, files.io, .{ .argv = try std.mem.concat(a, []const u8, &.{ &.{process.program orelse try std.process.executablePathAlloc(files.io, a)}, process.args }) });
            if (got.term != .exited or got.term.exited != 0) return s.failed("{s}\nNot upgraded: the copies of the server go on as before.", .{std.mem.trim(u8, got.stderr, "\n")});
            u.key = std.mem.trim(u8, got.stdout, " \n");
            u.asked = if (s.cluster) |k| k.address else "";
            // (the files that this server was started with: those of the other one)
            const here = try s.named(a, u);
            if (eql(u8, here.program, try where(a, &s.o))) u.program = "";
            if (eql(u8, here.templates, s.o.templates)) u.templates = "";
            if (eql(u8, here.descriptor, s.descriptor())) u.descriptor = "";
        }
        return std.fmt.allocPrint(a, "--upgrade {f}", .{std.json.fmt(u, .{})});
    }

    // Its files, by the names that the server's next start is likely to use
    // (the program compiled has them in it).
    fn named(s: *Serve, a: Allocator, u: live.Upgrade) !Site {
        const here = try files.resolve(a, ".");
        var out = Site{ .program = try where(a, &s.o), .templates = s.o.templates, .descriptor = s.descriptor() };
        inline for (.{ "program", "templates", "descriptor" }) |f| {
            const asked = @field(u, f);
            if (asked.len > 0) {
                const path = if (std.fs.path.isAbsolute(asked) or eql(u8, u.dir, here)) asked else try std.fs.path.join(a, &.{ u.dir, asked });
                const own = @field(out, f);
                if (own.len == 0 or !eql(u8, try files.resolve(a, own), try files.resolve(a, path))) @field(out, f) = path;
            }
        }
        return out;
    }

    fn pause_(x: *live.Server, w: *live.Switch) void {
        const j = w.a.create(Job) catch @panic("no memory");
        j.* = .{ .kind = .held, .held = w };
        atSwitcher(x).give(j) catch @panic("no memory");
    }

    // (a native server goes on as another program: nobody is to wait for an answer of this one then)
    fn waits(x: *live.Server, on: bool) void {
        if (!native) return;
        const s = atSwitcher(x);
        if (on) {
            const until = h2.clock() + 5000;
            if (s.grpc) |g| g.hold(until);
            if (s.server) |w| w.hold(5000);
        } else {
            if (s.server) |w| w.bell.end();
            if (s.grpc) |g| if (g.server) |*y| y.bell.end();
        }
    }

    fn stopProgram(x: *live.Server) anyerror!void {
        const s = atSwitcher(x);
        const k = s.cluster orelse return s.end();
        // (the switch is made in a copy of its files, and it may go on)
        errdefer x.why = s.why;
        const j = s.called.?.journal.?;
        j.say() catch {};
        if (!s.settled()) return s.failed("this copy of the server leads no more: ask again", .{});
        _ = try j.r.tell("settle", "", "");
        try k.copyNext();
    }

    // Until whoever asked by another copy, or asked that by this one, has the answer; or that long.
    fn told(s: *Serve, ms: i64) void {
        const until = h2.clock() + ms;
        while (s.cluster.?.asked.load(.acquire) > 0 and h2.clock() < until) pause(5);
    }

    // A copy that doesn't lead goes on with what it got, which may be another release.
    fn startNext(s: *Serve) !void {
        if (!native) return s.start();
        // (as another process: requests that it still passes on have little time)
        const until = h2.clock() + 300;
        if (s.grpc) |g| g.hold(until);
        if (s.server) |w| w.hold(300);
        defer {
            if (s.server) |w| w.bell.end();
            if (s.grpc) |g| if (g.server) |*y| y.bell.end();
        }
        s.told(5000);
        try s.start();
    }

    // All copies go on from what was made.
    fn goOver(s: *Serve, w: *live.Switch) !void {
        const k = s.cluster.?;
        const got = k.agreeNext(w.a) catch |e| {
            w.say("raisin: {s}\n", .{if (e == error.Failed) k.why else files.why(e)});
            w.status = 1;
            return;
        };
        if (w.what == .upgrade) try s.isNow(w.what.upgrade);
        s.end();
        s.leading = false;
        if (!try k.adopt(got.id, got.n)) return s.failed("{s} hasn't got the release that all copies agreed on", .{k.address});
        const goes_on = "The copies of the server go on from there.\n";
        if (native) {
            w.say(goes_on, .{});
            // (what another copy passed on ends with this process)
            if (live.isOwn(w.to)) {
                live.tell(w.a, w.to, "\x00{d}\n", .{w.status});
                _ = c.shutdown(w.to, c.SHUT.WR);
                s.told(2000);
            } else s.over_by = w;
        }
        defer s.over_by = null;
        try s.begin(try s.prepare(.recorded));
        try s.attach();
        // (it leads as before, if it still does: calls to other systems, and what clients wait for, go on)
        const now_ = k.copies.?.now();
        if (now_.role == .leader and now_.first == s.led) {
            s.leading = true;
            s.called.?.journal.?.leads = true;
            _ = s.call("lead", .{}) catch |e| if (!s.mends) return e;
        }
        if (s.grpc) |g| if (!s.mends) g.setup(s.plan.?, false) catch |e| if (!s.mends) return e;
        if (!native) w.say(goes_on, .{});
    }

    fn again(x: *live.Server, _: Allocator, w: *live.Switch, done: bool) anyerror!void {
        const s = atSwitcher(x);
        const what = w.what;
        if (s.cluster != null) {
            errdefer {
                x.why = s.why;
                say("{s}", .{s.why});
            }
            if (done) try s.goOver(w);
            return;
        }
        if (native) {
            errdefer {
                x.why = s.why;
                say("{s}", .{s.why});
            }
            s.over_by = w;
            defer s.over_by = null;
            _ = try s.current(true, s.listens());
            // (it is this one, which goes on below)
        }
        if (!native and done and what == .upgrade) try s.isNow(what.upgrade);
        errdefer {
            x.why = s.why;
            say("{s}", .{s.why});
        }
        try s.begin(try s.prepare(.recorded));
        if (s.grpc) |g| try g.setup(s.plan.?, false);
    }

    // The program that this server is said to serve is that one from now on.
    fn isNow(s: *Serve, u: live.Upgrade) !void {
        const a = s.a;
        const o = &s.o;
        const n = try s.named(a, u);
        o.program = try a.dupe(u8, n.program);
        if (native) o.at = o.program;
        o.templates = try a.dupe(u8, n.templates);
        const set = if (n.descriptor.len > 0) try with(a, "--descriptor_set=", n.descriptor) else "";
        for ([_]*std.ArrayList([]const u8){ &o.run, &o.compiler }) |all| {
            var kept: std.ArrayList([]const u8) = .empty;
            for (all.items) |y| if (!eql(u8, y, "--release") and !eql(u8, y, "--replay") and !starts(u8, y, "--forms=") and !starts(u8, y, "--descriptor_set=")) try kept.append(a, y);
            if (set.len > 0) try kept.append(a, set);
            all.* = kept;
        }
        try o.run.append(a, try with(a, "--forms=", o.templates));
    }

    // ---- the other threads

    fn fullDisk(x: *balance.Keeper) void {
        @as(*Serve, @alignCast(@fieldParentPtr("keeper", x))).is_full = true;
        _ = c.write(signals[1], "t", 1);
    }

    // An alarm that is due is noticed 10 ms later at most.
    fn watchRoom(room: *Room) void {
        room.watch(say);
    }

    fn tick(s: *Serve) void {
        var j = Job{ .kind = .tick };
        while (true) {
            pause(10);
            s.give(&j) catch {};
        }
    }

    // SIGTERM: the requests that came are answered first. SIGINT (Ctrl-C), or
    // another signal then: at once, but not in the middle of an update.
    var signals: [2]c.fd_t = undefined;

    fn noted(sig: std.posix.SIG) callconv(.c) void {
        const b = [_]u8{if (sig == .TERM) 't' else 'i'};
        _ = c.write(signals[1], &b, 1);
    }

    fn watch(s: *Serve) !void {
        if (c.pipe(&signals) != 0) return error.InputOutput;
        for (signals) |fd| _ = c.fcntl(fd, c.F.SETFD, @as(c_int, c.FD_CLOEXEC));
        const act = std.posix.Sigaction{ .handler = .{ .handler = noted }, .mask = std.posix.sigemptyset(), .flags = std.posix.SA.RESTART };
        std.posix.sigaction(.TERM, &act, null);
        std.posix.sigaction(.INT, &act, null);
        (try std.Thread.spawn(.{}, stops, .{s})).detach();
    }

    // A group ends when the server in front of it is gone, however that ended: its standard input is closed then.
    fn untilAlone(s: *Serve) void {
        var b: [64]u8 = undefined;
        while (true) {
            const n = c.read(0, &b, b.len);
            if (n == 0 or n < 0 and c.errno(n) != .INTR) return if (s.is_up.load(.acquire)) s.stop() else c._exit(1);
        }
    }

    fn stops(s: *Serve) void {
        var b: [1]u8 = undefined;
        while (c.read(signals[0], &b, 1) != 1) {}
        if (b[0] == 't') {
            // (another signal cuts it short)
            const t = std.Thread.spawn(.{}, drain, .{s}) catch return s.stop();
            t.detach();
            while (c.read(signals[0], &b, 1) != 1) {}
        }
        s.stop();
    }

    fn drain(s: *Serve) void {
        // (the pages go on while gRPC's requests are answered: what a form sends may answer one)
        const until = h2.clock() + @as(i64, @intCast(milliseconds(s.o.timeout).?));
        if (s.cluster) |k| if (k.takes()) {
            // (another leads then, so that clients of the others notice nothing but a pause)
            s.yields();
        };
        if (s.cluster) |k| k.handing.store(true, .release); // (it isn't to lead again)
        if (s.grpc) |g| g.drain(until);
        if (s.server) |w| w.close(5000);
        if (s.grpc) |g| g.idle(until); // (calls that the last requests made)
        if (s.cluster) |k| k.leaves();
        s.stop();
    }

    fn stop(s: *Serve) void {
        if (s.cluster) |k| if (k.isGuest()) {
            if (s.ledger) |l| l.close();
            c._exit(0); // (no program runs)
        };
        var j = Job{ .kind = .stop };
        s.do(&j) catch {};
    }

    // ---- a request

    fn answerPage(h: *web.Handler, a: Allocator, r: *const web.Request) anyerror!web.Answer {
        const s: *Serve = @alignCast(@fieldParentPtr("handler", h));
        const began = files.now();
        defer if (s.ledger) |l| if (!reads(r.*)) l.waited(1, files.now() - began);
        if (s.cluster) |k| return s.answerAmong(k, a, r);
        return (try s.answerHere(a, r)).?;
    }

    // null: this copy of the server doesn't lead.
    fn answerHere(s: *Serve, a: Allocator, r: *const web.Request) !?web.Answer {
        if (s.o.group.len > 0 and starts(u8, r.path, groups.INSIDE)) return s.inside(a, r);
        const request = pageRequest(a, r, s.o.proxy, s.o.now) catch |e| return try notRead(a, e);
        if (s.readers) |x| if (reads(request)) if (try x.call(a, "handle", .{request})) |got| {
            var asks: []const u8 = "";
            if (try pages.answerOf(a, got.value, got.body, &asks)) |y| return try s.answered(a, y);
        };
        var j = Job{ .kind = .page, .a = a, .request = request, .epoch = epochOf(r) };
        try s.do(&j);
        if (j.elsewhere) return null;
        const question = j.asks orelse return try s.answered(a, j.answer);
        j = .{ .kind = .answered, .a = a, .question = .{ .text = question }, .said = .{ .text = if (native) NO_PROMPT else try @import("question.zig").ask(a, question) } };
        try s.do(&j);
        if (j.elsewhere) return try Cluster.unavailable(a, "this copy of the server leads no more");
        return try s.answered(a, j.answer);
    }

    // (for tests: RAISIN_TELLS_COPY has an answer say which copy made it)
    fn answered(s: *Serve, a: Allocator, x: web.Answer) !web.Answer {
        const k = s.cluster orelse return x;
        if (files.env("RAISIN_TELLS_COPY") == null) return x;
        var out = x;
        out.headers = try std.mem.concat(a, web.Header, &.{ x.headers, &.{.{ .name = "Answered-By", .value = k.address }} });
        return out;
    }

    /// What is said of a request that pageRequest can't read.
    pub fn notRead(a: Allocator, e: anyerror) !web.Answer {
        return web.Answer.text(a, 400, switch (e) {
            error.Semicolon => "invalid semicolon separator in query",
            error.Invalid => "invalid URL escape",
            else => return e,
        });
    }

    /// now: --now.
    pub fn pageRequest(a: Allocator, r: *const web.Request, proxy: bool, now: []const u8) !Page {
        const query = try pairs(a, r.query);
        var form: []const Pair = &.{};
        const type_ = r.header("Content-Type") orelse "";
        const media = std.mem.trim(u8, type_[0 .. std.mem.indexOfScalar(u8, type_, ';') orelse type_.len], " \t");
        if ((eql(u8, r.method, "POST") or eql(u8, r.method, "PUT") or eql(u8, r.method, "PATCH")) and std.ascii.eqlIgnoreCase(media, "application/x-www-form-urlencoded"))
            form = try pairs(a, r.body);
        var host = r.header("Host") orelse "";
        var scheme: []const u8 = "http";
        if (proxy) {
            if (r.header("X-Forwarded-Host")) |x| if (x.len > 0) {
                host = std.mem.trim(u8, x[0 .. std.mem.indexOfScalar(u8, x, ',') orelse x.len], " \t");
            };
            if (r.header("X-Forwarded-Proto")) |x| if (x.len > 0) {
                scheme = try std.ascii.allocLowerString(a, std.mem.trim(u8, x[0 .. std.mem.indexOfScalar(u8, x, ',') orelse x.len], " \t"));
            };
        }
        return .{
            .method = r.method,
            .path = r.path,
            .query = .{ .all = query },
            .referer = try web.utf8(a, r.header("Referer") orelse ""),
            .host = try web.utf8(a, host),
            .scheme = try web.utf8(a, scheme),
            .form = .{ .all = form },
            .form_all = .{ .all = form },
            .time = if (now.len > 0) now else try timeText(a),
            .origin = try web.utf8(a, r.header("Origin") orelse ""),
            .json = if (starts(u8, type_, "application/json")) try web.utf8(a, r.body) else "",
            .accept = try web.utf8(a, r.header("Accept") orelse ""),
            .cookies = .{ .all = try cookies(a, r) },
        };
    }
};

/// A request, as serve.ray's handle takes it.
const Page = struct {
    method: []const u8,
    path: []const u8,
    query: Firsts,
    referer: []const u8,
    host: []const u8,
    scheme: []const u8,
    form: Firsts,
    form_all: Lists, // (every value of a field sent more than once: the admin's checkboxes)
    time: []const u8,
    origin: []const u8,
    json: []const u8,
    accept: []const u8,
    cookies: Firsts,
};

pub const Pair = struct { name: []const u8, value: []const u8 };

// {name: its first value}
const Firsts = struct {
    all: []const Pair, // sorted by name
    pub fn jsonStringify(x: Firsts, w: *std.json.Stringify) !void {
        try w.beginObject();
        for (x.all, 0..) |p, i| {
            if (i > 0 and eql(u8, x.all[i - 1].name, p.name)) continue;
            try w.objectField(p.name);
            try w.write(p.value);
        }
        try w.endObject();
    }
};

// {name: [its values]}
const Lists = struct {
    all: []const Pair,
    pub fn jsonStringify(x: Lists, w: *std.json.Stringify) !void {
        try w.beginObject();
        for (x.all, 0..) |p, i| {
            if (i == 0 or !eql(u8, x.all[i - 1].name, p.name)) {
                try w.objectField(p.name);
                try w.beginArray();
            }
            try w.write(p.value);
            if (i + 1 == x.all.len or !eql(u8, x.all[i + 1].name, p.name)) try w.endArray();
        }
        try w.endObject();
    }
};

// JSON that is one already.
const Raw = struct {
    text: []const u8 = "null",
    pub fn jsonStringify(x: Raw, w: *std.json.Stringify) !void {
        try w.print("{s}", .{x.text});
    }
};

fn sorted(all: []Pair) []const Pair {
    // (values keep their order)
    std.sort.block(Pair, all, {}, struct {
        fn less(_: void, x: Pair, y: Pair) bool {
            return std.mem.lessThan(u8, x.name, y.name);
        }
    }.less);
    return all;
}

// What a query or a form says, sorted by name.
pub fn pairs(a: Allocator, text: []const u8) ![]const Pair {
    var out: std.ArrayList(Pair) = .empty;
    var parts = std.mem.splitScalar(u8, text, '&');
    while (parts.next()) |p| {
        if (p.len == 0) continue;
        if (std.mem.indexOfScalar(u8, p, ';') != null) return error.Semicolon;
        const eq = std.mem.indexOfScalar(u8, p, '=') orelse p.len;
        try out.append(a, .{ .name = try web.unescape(a, p[0..eq], true), .value = try web.unescape(a, p[@min(eq + 1, p.len)..], true) });
    }
    return sorted(out.items);
}

fn cookies(a: Allocator, r: *const web.Request) ![]const Pair {
    var out: std.ArrayList(Pair) = .empty;
    for (r.headers) |h| {
        if (!std.ascii.eqlIgnoreCase(h.name, "Cookie")) continue;
        var parts = std.mem.splitScalar(u8, h.value, ';');
        while (parts.next()) |part| {
            const p = std.mem.trim(u8, part, " \t");
            const eq = std.mem.indexOfScalar(u8, p, '=') orelse continue;
            var v = p[eq + 1 ..];
            if (v.len > 1 and v[0] == '"' and v[v.len - 1] == '"') v = v[1 .. v.len - 1];
            const fine = for (v) |b| {
                if (b < ' ' or b >= 127 or b == '"' or b == '\\') break false;
            } else eq > 0 and std.unicode.utf8ValidateSlice(p[0..eq]);
            // (of two with one name, the last one counts)
            if (fine) try out.insert(a, 0, .{ .name = p[0..eq], .value = v });
        }
    }
    return sorted(out.items);
}

fn with(a: Allocator, x: []const u8, y: []const u8) ![]const u8 {
    return std.mem.concat(a, u8, &.{ x, y });
}

fn pause(ms: u32) void {
    std.Io.sleep(files.io, .fromMilliseconds(ms), .awake) catch {};
}

// Now, as "2026-11-13T12:00:00Z".
fn timeText(a: Allocator) ![]const u8 {
    const t = disk.Civil.of(@divFloor(files.now(), std.time.ns_per_s));
    return std.fmt.allocPrint(a, "{f}T{f}Z", .{ t.date(), t.clock() });
}

// The Unix time of such a text (or with ".123", or "+01:00" for the "Z"), or null.
pub fn seconds(text: []const u8) ?f64 {
    if (text.len < 20 or text[10] != 'T') return null;
    const whole = disk.Civil.parse(text[0..19]) orelse return null;
    var rest = text[19..];
    var part: f64 = 0;
    if (rest[0] == '.') {
        const n = for (rest[1..], 1..) |b, i| {
            if (!std.ascii.isDigit(b)) break i;
        } else return null;
        part = std.fmt.parseFloat(f64, rest[0..n]) catch return null;
        rest = rest[n..];
    }
    const base = @as(f64, @floatFromInt(whole)) + part;
    if (eql(u8, rest, "Z")) return base;
    if (rest.len != 6 or rest[3] != ':' or (rest[0] != '+' and rest[0] != '-')) return null;
    const h = std.fmt.parseInt(u8, rest[1..3], 10) catch return null;
    const m = std.fmt.parseInt(u8, rest[4..6], 10) catch return null;
    const off = @as(f64, @floatFromInt(@as(i64, h) * 3600 + @as(i64, m) * 60));
    return if (rest[0] == '+') base - off else base + off;
}

// As Go has a duration: 300ms, 1.5s, 2m, 1h.
pub fn milliseconds(x: []const u8) ?u64 {
    for ([_]struct { []const u8, f64 }{ .{ "ms", 1 }, .{ "s", 1000 }, .{ "m", 60_000 }, .{ "h", 3_600_000 } }) |u| if (std.mem.endsWith(u8, x, u[0])) {
        const n = std.fmt.parseFloat(f64, x[0 .. x.len - u[0].len]) catch return null;
        return if (n > 0 and n < 1e9) @trunc(n * u[1]) else null;
    };
    return null;
}
