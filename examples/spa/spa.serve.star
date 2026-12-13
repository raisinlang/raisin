# Appointments for a spa: a port of a # Django app to starserve.
#
#     bin/starserve --journal=spa.journal examples/spa/spa.star
#
# Booking takes three pages, and no account: pick a day and how you'll
# prepare (index.html), a time (pick_time.html), how you'll pay
# (pick_pay.html), and then the form posts an appointment_request. The
# times offered are computed here, for every upcoming day and way to
# prepare, as `slots`: a page shows the one its query selects
# (?slots.day=Monday&slots.prep=bath&slots.first=on), and its links to
# earlier and later times select others by id. The attendants (users in
# `admins`) see the appointments at /attendant and everything at /admin,
# where they also set a day's hours (day_config). Not ported: text
# messages (Twilio), the contact remembered in a cookie.

load("calendar.star", "day_name", "from_rfc3339", "clock", "civil_from_days", "from_clock", "from_iso", "hhmm", "instant", "iso", "local", "weekday", "zman")

# ---- configuration
LATITUDE = 40.85139828693182
LONGITUDE = -73.93642913006643
BEST_TIME = 18 * 60                  # the time to fill first
WEEKDAY_APPOINTMENT_MINUTES = 10
FRIDAY_APPOINTMENT_MINUTES = 5
EARLIEST_OPEN = 17 * 60
EARLIEST_CLOSE = 21 * 60
# minutes before the zman to open (negative: after it)
OPEN_MINUTES = {"Friday": 5, "Saturday": 65}
WEEKDAY_OPEN_MINUTES = -30
LATEST_CLOSE = {"Saturday": 23 * 60 + 59}
NONSATURDAY_LATEST_CLOSE = 23 * 60
# the fewest minutes to be open (but not past the latest close)
TOTAL_MINUTES = {"Friday": 60}
NONFRIDAY_TOTAL_MINUTES = 2 * 60 + 30
PREP_MINUTES = {"bath": 30, "shower": 10, "athome": 5}
PREP_MINUTES_AT_CLOSE = {"bath": 50, "shower": 25, "athome": 15}
FEE = "$25, suggested"
PAYMENT_LINK = "https://square.link/u/nope"
PHONE = "212-555-1212"
SHOWN = 3                            # times on a page

# ---- the users: attendants, whom an admin adds at /admin/user (no one
# signs up; the first user may, on /signup)
a user:
    name: ""
    password: ""

admins : ["admin"]                   # who may see the appointments
anonymous_posts : ["appointment_request"]   # anyone may book

# ---- a day's own hours, instead of the zman's (set at /admin/day_config)
a day_config:
    date: ""                         # 2026-12-24
    opening: ""                      # 18:00
    closing: ""                      # 21:00
    first_come_first_served: False

time : 0.0                           # now (starserve's: seconds since 1970)

def hours(day, configs):
    """When the spa is open on a day: struct(zman, open, close, fcfs),
    minutes of the day."""
    name = day_name(day)
    z = zman(day, LATITUDE, LONGITUDE) ?? 0
    for c in configs:
        if from_iso(c.date) == day and hhmm(c.opening) >= 0 and hhmm(c.closing) >= 0:
            return struct(zman = z, open = hhmm(c.opening), close = hhmm(c.closing), fcfs = c.first_come_first_served)
    opening = z + OPEN_MINUTES.get(name, WEEKDAY_OPEN_MINUTES) - z % 5
    opening = max(opening, EARLIEST_OPEN)
    close = opening + TOTAL_MINUTES.get(name, NONFRIDAY_TOTAL_MINUTES)
    close = min(max(close, EARLIEST_CLOSE), LATEST_CLOSE.get(name, NONSATURDAY_LATEST_CLOSE))
    return struct(zman = z, open = opening, close = close, fcfs = name == "Friday")

def offered(h, prep, start, taken):
    """The times offered from minute start on: ([minutes], whether there are later ones)."""
    step = FRIDAY_APPOINTMENT_MINUTES if h.fcfs else WEEKDAY_APPOINTMENT_MINUTES
    times = []
    candidate = start
    for _ in range(100):
        if candidate + PREP_MINUTES_AT_CLOSE[prep] > h.close:
            return times, False
        if len(times) == SHOWN:
            break
        if candidate + PREP_MINUTES[prep] >= h.zman and candidate not in taken:
            times.append(candidate)
            if h.fcfs:
                break
        candidate = candidate + step
    return times, True

def day_slots(day, today, now_minute, asked, h, taken):
    """The pages of times offered on a day to who prepares as asked."""
    name = day_name(day)
    prep = "athome" if h.fcfs else asked
    step = FRIDAY_APPOINTMENT_MINUTES if h.fcfs else WEEKDAY_APPOINTMENT_MINUTES
    best = h.open if h.fcfs else BEST_TIME
    rounded = h.open
    for _ in range(1000):
        if rounded >= best:
            break
        rounded = rounded + step
    key = lambda start: "%s-%s-%d" % (name, asked, start)
    first = rounded if h.open < rounded else h.open
    todo = [(first, h.open < rounded)]
    seen = {}
    out = []
    for _ in range(50):
        if not todo:
            break
        start, earlier = todo.pop(0)
        if start in seen:
            continue
        seen[start] = True
        times, later = offered(h, prep, start, taken)
        later = later and len(times) == SHOWN and not h.fcfs
        earlier = earlier and not h.fcfs
        if earlier:
            todo.append((h.open, False))
        last = (times[-1] ?? 0) if times else 0
        if later:
            todo.append((last + step, True))
        out.append(struct(
            id = key(start), day = name, prep = asked, first = start == first,
            date = "%s, %s" % (name, iso(day)), times = [clock(t) for t in times],
            earlier = key(h.open) if earlier else "", later = key(last + step) if later else "",
            zman = clock(h.zman), closing = clock(h.close), fcfs = h.fcfs,
            too_late = day == today and now_minute > h.open,
        ))
    return out

def all_slots(now, appointments, configs):
    today, minute = local(now)
    out = []
    for day in range(today, today + 7):
        h = hours(day, configs) ?? struct(zman = 0, open = 0, close = 0, fcfs = False)
        taken = [a.minute for a in appointments if a.day == iso(day)]
        for prep in ("bath", "shower", "athome"):
            out.extend(day_slots(day, today, minute, prep, h, taken) ?? [])
    return out

def upcoming_days(now):
    """The names of the next seven days, today's first."""
    today, _ = local(now)
    return [day_name(d) for d in range(today, today + 7)]

def next_wakeup(now, configs):
    """When the times offered next change: a day's opening, or midnight."""
    today, _ = local(now)
    times = [instant(today + 1, 0)]
    for day in (today, today + 1):
        t = instant(day, hours(day, configs).open) + 60
        if t > now:
            times.append(t)
    return min(times)

def digits(text):
    return "".join([c for c in text.elems() if c.isalnum() or c == "_"])

def asked(request):
    """The day and minute a request asks for: the next day of its name
    (today's included), as of when it was made; (-1, -1) if it names none."""
    today, _ = local(from_rfc3339(request.time))
    days = [d for d in range(today, today + 7) if day_name(d) == request.day]
    m = from_clock(request.at)
    return ((days[0] ?? -1) if days else -1), m

def booking(request, appointments, configs):
    """The day (iso) and minute of the appointment a request asks for, or
    fail(): a day and time it names, not after the spa opened that day,
    and not anyone else's."""
    day, m = asked(request)
    if day < 0 or m < 0:
        fail("pick a day and a time")
    today, minute = local(from_rfc3339(request.time))
    if day == today and minute > hours(day, configs).open:
        fail("the spa has opened already: please call %s regarding an appointment today" % PHONE)
    me = digits(request.contact)
    for a in appointments:
        if a.contact != me and a.day == iso(day) and a.minute == m:
            fail("%s on %s was just taken: please pick another time" % (request.at, request.day))
    return iso(day), m

# ---- the appointments: one per contact (a new one replaces it)
an appointment on appointment_request:
    id id: digits(appointment_request.contact)
    owner: ""                        # no one's: only the admins see it
    contact: digits(appointment_request.contact)
    when: booking(appointment_request, [a for a in appointment], [c for c in day_config])
    day: appointment.when[0]
    minute: appointment.when[1]
    arrival: appointment_request.at
    prep: appointment_request.prep ?? "athome"
    textable: appointment_request.textconfirm == "yes"
    payment: appointment_request.payment
    notes: appointment_request.notes
    created: appointment_request.time

slots : all_slots(time, [a for a in appointment], [c for c in day_config])
days : upcoming_days(time)
alarm : (next_wakeup(int(time) ?? 0, [c for c in day_config]) * 1.0) if time > 0 else None

def agenda_of(now, appointments):
    """The attendants' list: upcoming appointments by day."""
    today, _ = local(now)
    ahead = sorted([a for a in appointments if from_iso(a.day) >= today], key = lambda a: (a.day, a.minute))
    by = {d: [a for a in ahead if a.day == d] for d in sorted(set([a.day for a in ahead]))}
    return [struct(id = d, owner = "", date = "%s, %s" % (day_name(from_iso(d)), d), count = len(xs),
                   appointments = [struct(arrival = a.arrival, prep = a.prep, contact = a.contact, payment = a.payment, notes = a.notes) for a in xs])
            for d, xs in sorted(by.items())]

agenda : agenda_of(time, [a for a in appointment])

# What the program says to a booking: shown on the page after it.
said on appointment_request: "Terrific! You are scheduled for " + appointment.arrival + " PM on " + appointment.day + "!"
print(said)
_serve_sync : ""
print("%serve", "user", repr(user))
print("%serve", "user_error", repr(user_error))
print("%serve", "admins", repr(admins))
print("%serve", "anonymous_posts", repr(anonymous_posts))
print("%serve", "day_config", repr(day_config))
print("%serve", "day_config_error", repr(day_config_error))
print("%serve", "time", repr(time))
print("%serve", "appointment", repr(appointment))
print("%serve", "appointment_error", repr(appointment_error))
print("%serve", "slots", repr(slots))
print("%serve", "days", repr(days))
print("%serve", "alarm", repr(alarm))
print("%serve", "agenda", repr(agenda))
print("%serve", "said", repr(said))
print("%serve", "appointment_request", repr(appointment_request))
print("%serve", "appointment_request_error", repr(appointment_request_error))
print("%serve", "sync", _serve_sync)
