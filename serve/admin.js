// The admin's script (serve.ray's /admin): conveniences only; every page
// works without it. The theme toggle (auto, light, dark), filtering the
// list of variables, choosing all the rows of a table for an action (and
// counting them), dates and times chosen from a calendar and a clock (as
// Django's DateTimeShortcuts), and a question before leaving a form
// changed but not saved.
(function () {
  "use strict";
  var root = document.documentElement;
  var KEY = "raisin-admin-theme";

  var toggle = document.querySelector(".theme-toggle");
  if (toggle) {
    toggle.hidden = false;
    var label = function () {
      var t = root.dataset.theme || "auto";
      toggle.title = "Theme: " + t + " (click to change)";
    };
    label();
    toggle.addEventListener("click", function () {
      var order = ["auto", "light", "dark"];
      var next = order[(order.indexOf(root.dataset.theme || "auto") + 1) % order.length];
      root.dataset.theme = next;
      try { localStorage.setItem(KEY, next); } catch (e) {}
      label();
    });
  }

  var filter = document.getElementById("nav-filter");
  if (filter) {
    filter.hidden = false;
    filter.addEventListener("input", function () {
      var q = filter.value.trim().toLowerCase();
      document.querySelectorAll("#nav-sidebar section").forEach(function (section) {
        var any = false;
        section.querySelectorAll("li").forEach(function (li) {
          var show = li.textContent.toLowerCase().indexOf(q) >= 0;
          li.hidden = !show;
          any = any || show;
        });
        section.hidden = !any;
      });
    });
  }

  // the prompt (/admin/ask): Ctrl-Enter (or Cmd-Enter) asks
  document.querySelectorAll("form.ask textarea").forEach(function (t) {
    t.addEventListener("keydown", function (e) {
      if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); t.form.requestSubmit(); }
    });
  });

  var all = document.getElementById("action-toggle");
  var counter = document.querySelector(".action-counter");
  var boxes = Array.prototype.slice.call(document.querySelectorAll('#result_list input[name="_selected"]'));
  var update = function () {
    var n = boxes.filter(function (b) { return b.checked; }).length;
    boxes.forEach(function (b) { b.closest("tr").classList.toggle("selected", b.checked); });
    if (counter) counter.textContent = n + " of " + boxes.length + " selected";
    if (all) {
      all.checked = n > 0 && n === boxes.length;
      all.indeterminate = n > 0 && n < boxes.length;
    }
  };
  if (all) {
    all.addEventListener("change", function () {
      boxes.forEach(function (b) { b.checked = all.checked; });
      update();
    });
  }
  var last = null;
  boxes.forEach(function (b) {
    b.addEventListener("click", function (e) { // shift-click: the rows between too
      if (e.shiftKey && last !== null) {
        var i = boxes.indexOf(b), j = boxes.indexOf(last);
        boxes.slice(Math.min(i, j), Math.max(i, j) + 1).forEach(function (x) { x.checked = b.checked; });
      }
      last = b;
      update();
    });
  });
  update();

  // Dates and times as Django's admin has them: a text input (2026-12-24,
  // 18:00) with Today | a calendar, and Now | a clock, beside it, each
  // opening a little box to choose from; a date and time (datetime-local)
  // is a date's and a time's input, joined in the hidden one it posts.
  var two = function (n) { return (n < 10 ? "0" : "") + n; };
  var isoDate = function (d) { return d.getFullYear() + "-" + two(d.getMonth() + 1) + "-" + two(d.getDate()); };
  var parseDate = function (s) {
    var m = /^\s*(\d{4})-(\d{1,2})-(\d{1,2})\s*$/.exec(s || "");
    if (!m) return null;
    var d = new Date(+m[1], +m[2] - 1, +m[3]);
    return d.getMonth() === +m[2] - 1 ? d : null;
  };
  var normalTime = function (s) {  // 6:5, 0605, 18 → 06:05, 06:05, 18:00
    var m = /^\s*(\d{1,2})(?::(\d{1,2})|(\d{2}))?(?::(\d{2}))?\s*$/.exec(s || "");
    var mm = +(m && (m[2] || m[3]) || 0);
    if (!m || +m[1] > 23 || mm > 59) return null;
    return two(+m[1]) + ":" + two(mm) + (m[4] ? ":" + m[4] : "");
  };
  var MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
  var DAYS = ["S", "M", "T", "W", "T", "F", "S"];
  var ICONS = {
    calendar: '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="1.5" y="2.5" width="13" height="12" rx="2" fill="none" stroke="currentColor"/><path d="M1.5 6h13M5 1v3M11 1v3" stroke="currentColor"/><rect x="4" y="8" width="2" height="2" fill="currentColor"/><rect x="7" y="8" width="2" height="2" fill="currentColor"/><rect x="10" y="8" width="2" height="2" fill="currentColor"/><rect x="4" y="11" width="2" height="2" fill="currentColor"/><rect x="7" y="11" width="2" height="2" fill="currentColor"/></svg>',
    clock: '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6.5" fill="none" stroke="currentColor"/><path d="M8 4v4l2.5 2" fill="none" stroke="currentColor" stroke-linecap="round"/></svg>'
  };
  var open = null;  // the box shown: {box, button}
  var close = function (focus) {
    if (!open) return;
    var o = open;
    open = null;
    o.box.remove();
    o.button.setAttribute("aria-expanded", "false");
    if (focus) o.button.focus();
  };
  document.addEventListener("click", function (e) {
    if (open && !open.box.contains(e.target) && !open.button.contains(e.target)) close(false);
  });
  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape" && open) { e.preventDefault(); close(true); }
  });
  window.addEventListener("resize", function () { close(false); });
  var set = function (input, v) {
    input.value = v;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  };
  var el = function (tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  };
  var linkButton = function (text, onclick) {
    var b = el("button", "dt-link", text);
    b.type = "button";
    b.addEventListener("click", function (e) { e.preventDefault(); onclick(); });
    return b;
  };
  var show = function (button, box) {
    close(false);
    document.body.appendChild(box);
    var r = button.getBoundingClientRect();
    var left = r.left + window.scrollX;
    left = Math.max(8, Math.min(left, window.scrollX + document.documentElement.clientWidth - box.offsetWidth - 8));
    var top = r.bottom + window.scrollY + 6;
    if (r.bottom + box.offsetHeight + 12 > window.innerHeight && r.top > box.offsetHeight + 12) top = r.top + window.scrollY - box.offsetHeight - 6;
    box.style.left = left + "px";
    box.style.top = top + "px";
    button.setAttribute("aria-expanded", "true");
    open = { box: box, button: button };
    var f = box.querySelector(".selected button, .today button, button");
    if (f) f.focus();
  };

  var calendar = function (input, button) {
    var chosen = parseDate(input.value);
    var shown = chosen || new Date();
    var year = shown.getFullYear(), month = shown.getMonth();
    var min = parseDate(input.dataset.min), max = parseDate(input.dataset.max);
    var box = el("div", "dt-popup calendarbox");
    box.setAttribute("role", "dialog");
    box.setAttribute("aria-label", "Choose a date");
    var pick = function (d) { set(input, isoDate(d)); close(true); };
    var draw = function () {
      box.textContent = "";
      var nav = el("div", "calendarnav");
      var prev = linkButton("‹", function () { month -= 1; if (month < 0) { month = 11; year -= 1; } draw(); box.querySelector(".calendarnav-previous").focus(); });
      prev.className = "calendarnav-previous";
      prev.setAttribute("aria-label", "Previous month");
      var next = linkButton("›", function () { month += 1; if (month > 11) { month = 0; year += 1; } draw(); box.querySelector(".calendarnav-next").focus(); });
      next.className = "calendarnav-next";
      next.setAttribute("aria-label", "Next month");
      nav.appendChild(prev);
      nav.appendChild(el("h2", null, MONTHS[month] + " " + year));
      nav.appendChild(next);
      box.appendChild(nav);
      var table = el("table", "calendar");
      var head = el("tr");
      DAYS.forEach(function (d) { head.appendChild(el("th", null, d)); });
      table.appendChild(el("thead")).appendChild(head);
      var body = el("tbody");
      var first = new Date(year, month, 1).getDay();
      var n = new Date(year, month + 1, 0).getDate();
      var today = isoDate(new Date());
      var row = el("tr");
      for (var i = 0; i < first; i++) row.appendChild(el("td", "nonday"));
      for (var day = 1; day <= n; day++) {
        var d = new Date(year, month, day);
        var td = el("td");
        if (isoDate(d) === today) td.classList.add("today");
        if (chosen && isoDate(d) === isoDate(chosen)) td.classList.add("selected");
        var b = el("button", null, String(day));
        b.type = "button";
        b.setAttribute("aria-label", MONTHS[month] + " " + day + ", " + year);
        if ((min && d < min) || (max && d > max)) b.disabled = true;
        b.addEventListener("click", (function (d) { return function () { pick(d); }; })(d));
        td.appendChild(b);
        row.appendChild(td);
        if ((first + day) % 7 === 0) { body.appendChild(row); row = el("tr"); }
      }
      if (row.children.length) {
        while (row.children.length < 7) row.appendChild(el("td", "nonday"));
        body.appendChild(row);
      }
      table.appendChild(body);
      box.appendChild(table);
      var quick = el("div", "calendar-shortcuts");
      [["Yesterday", -1], ["Today", 0], ["Tomorrow", 1]].forEach(function (q, i) {
        if (i) quick.appendChild(el("span", "sep", "|"));
        quick.appendChild(linkButton(q[0], function () { var d = new Date(); d.setDate(d.getDate() + q[1]); pick(d); }));
      });
      box.appendChild(quick);
      var cancel = el("p", "calendar-cancel");
      cancel.appendChild(linkButton("Cancel", function () { close(true); }));
      box.appendChild(cancel);
    };
    draw();
    return box;
  };

  var clock = function (input, button) {
    var box = el("div", "dt-popup clockbox");
    box.setAttribute("role", "dialog");
    box.setAttribute("aria-label", "Choose a time");
    box.appendChild(el("h2", null, "Choose a time"));
    var ul = el("ul", "timelist");
    var now = new Date();
    [["Now", two(now.getHours()) + ":" + two(now.getMinutes())], ["Midnight", "00:00"], ["6 a.m.", "06:00"], ["Noon", "12:00"], ["6 p.m.", "18:00"]].forEach(function (t) {
      var li = el("li");
      if (normalTime(input.value) === t[1] && t[0] !== "Now") li.className = "selected";
      li.appendChild(linkButton(t[0], function () { set(input, t[1]); close(true); }));
      ul.appendChild(li);
    });
    box.appendChild(ul);
    var cancel = el("p", "calendar-cancel");
    cancel.appendChild(linkButton("Cancel", function () { close(true); }));
    box.appendChild(cancel);
    return box;
  };

  var shortcuts = function (input, date) {
    var span = el("span", "datetimeshortcuts");
    span.appendChild(linkButton(date ? "Today" : "Now", function () {
      var d = new Date();
      set(input, date ? isoDate(d) : two(d.getHours()) + ":" + two(d.getMinutes()));
    }));
    span.appendChild(el("span", "sep", "|"));
    var b = el("button", "dt-icon " + (date ? "date-icon" : "clock-icon"));
    b.type = "button";
    b.title = date ? "Choose a date" : "Choose a time";
    b.setAttribute("aria-label", b.title);
    b.setAttribute("aria-haspopup", "dialog");
    b.setAttribute("aria-expanded", "false");
    b.innerHTML = date ? ICONS.calendar : ICONS.clock;
    b.addEventListener("click", function (e) {
      e.preventDefault();
      if (open && open.button === b) { close(true); return; }
      show(b, date ? calendar(input, b) : clock(input, b));
    });
    span.appendChild(b);
    return span;
  };

  var textual = function (input, date) {  // a date's or time's input, as text
    if (input.min) input.dataset.min = input.min;
    if (input.max) input.dataset.max = input.max;
    input.removeAttribute("min");
    input.removeAttribute("max");
    input.removeAttribute("step");
    input.type = "text";
    input.classList.add(date ? "vDateField" : "vTimeField");
    input.size = date ? 10 : 8;
    input.placeholder = date ? "YYYY-MM-DD" : "HH:MM";
    input.autocomplete = "off";
    input.addEventListener("blur", function () {  // 2026-1-5 → 2026-01-05, 6:5 → 06:05
      if (input.value.trim() === "") return;
      var v = date ? (parseDate(input.value) && isoDate(parseDate(input.value))) : normalTime(input.value);
      if (v && v !== input.value) set(input, v);
    });
    input.insertAdjacentElement("afterend", shortcuts(input, date));
  };

  document.querySelectorAll('#content form input[type="date"], #content form input[type="time"]').forEach(function (input) {
    textual(input, input.type === "date");
  });
  document.querySelectorAll('#content form input[type="datetime-local"]').forEach(function (input) {
    var parts = (input.value || "").split("T");
    var wrap = el("span", "datetime");
    var make = function (date, value, label) {
      var x = el("input");
      x.type = date ? "date" : "time";
      x.value = value || "";
      x.setAttribute("aria-label", label);
      if (input.required) x.required = true;
      var row = el("span", "datetime-part");
      row.appendChild(el("span", "datetime-label", label + ":"));
      row.appendChild(x);
      wrap.appendChild(row);
      textual(x, date);
      return x;
    };
    var label = input.labels && input.labels[0];
    var d = make(true, parts[0], "Date");
    var t = make(false, (parts[1] || "").slice(0, 5), "Time");
    if (input.id) { d.id = input.id; input.removeAttribute("id"); }
    input.type = "hidden";
    input.required = false;
    var join = function () { input.value = d.value && t.value ? d.value + "T" + t.value : d.value ? d.value + "T00:00" : ""; };
    d.addEventListener("input", join);
    t.addEventListener("input", join);
    input.insertAdjacentElement("afterend", wrap);
    if (label) label.htmlFor = d.id;
  });

  document.querySelectorAll("form[novalidate]").forEach(function (form) {
    var changed = false;
    form.addEventListener("input", function () { changed = true; });
    form.addEventListener("submit", function () { changed = false; });
    window.addEventListener("beforeunload", function (e) {
      if (changed) { e.preventDefault(); e.returnValue = ""; }
    });
  });
})();
