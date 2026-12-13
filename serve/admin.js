// The admin's script (serve.rey's /admin): conveniences only; every page
// works without it. The theme toggle (auto, light, dark), filtering the
// list of variables, choosing all the rows of a table for an action (and
// counting them), Today and Now beside dates and times, and a question
// before leaving a form changed but not saved.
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

  // Today and Now beside a form's dates and times (Django's shortcuts)
  var two = function (n) { return (n < 10 ? "0" : "") + n; };
  document.querySelectorAll('#content form input[type="date"], #content form input[type="time"]').forEach(function (input) {
    var date = input.type === "date";
    var span = document.createElement("span");
    span.className = "shortcuts";
    var b = document.createElement("button");
    b.type = "button";
    b.textContent = date ? "Today" : "Now";
    b.addEventListener("click", function () {
      var d = new Date();
      input.value = date ? d.getFullYear() + "-" + two(d.getMonth() + 1) + "-" + two(d.getDate()) : two(d.getHours()) + ":" + two(d.getMinutes());
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    span.appendChild(b);
    input.insertAdjacentElement("afterend", span);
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
