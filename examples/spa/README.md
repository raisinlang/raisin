# Spa appointments

A port of spa, a spa's booking site, to bin/raisinserve (without its text messages):

    bin/raisinserve --journal=spa.journal examples/spa/spa.ray

- calendar.ray: dates, New York local time (with DST) and the NOAA
  sunset calculation the zmanim library does, in plain Raisin.
- spa.ray: the opening time of each day (from that day's zman, as
  spa computes it, or what an admin sets in `day_config` at
  /admin/day_config), the times
  offered (`slots`), and the appointments: one per contact number, a new
  request replacing the old one, refused (`fail`) if someone else has
  that time or the spa has opened already that day. `alarm` wakes the
  program when the spa opens and at midnight, so what is offered
  follows the clock.
- index.html → pick_time.html → pick_pay.html are GET forms that carry
  the choices in the query (`$query.contact`, `?slots.day=Monday`); the
  last one posts the request, without an account (`anonymous_posts`).
- attendant.html is the attendants' list, for the users in `admins`
  (the first to sign up at /signup should be `admin`).

Test: tests/serve.sh (tests/serve/spa.out).
