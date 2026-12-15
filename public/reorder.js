// Manage page: drag items by their handle to reorder (mouse, touch and pen
// through Pointer Events), arrow keys on a focused handle, and the star
// toggle without a page reload. Without JavaScript the page falls back to
// up/down buttons and a plain star form.
(function () {
  var list = document.querySelector("[data-reorder]");
  if (!list) return;
  var saveUrl = list.getAttribute("data-reorder");
  var hint = document.querySelector(".reorder-hint");
  if (hint) hint.hidden = false;
  list.querySelectorAll(".grip").forEach(function (g) { g.hidden = false; });

  function rows() { return Array.prototype.slice.call(list.children).filter(function (el) { return el.dataset.id; }); }
  // Bought items (shown to managers) sit at the end and can't be dragged past.
  function draggable(el) { return el && el.dataset.id ? el : null; }
  function orderKey() { return rows().map(function (li) { return li.dataset.id; }).join(","); }

  function post(url, fields) {
    var body = new FormData();
    fields.forEach(function (kv) { body.append(kv[0], kv[1]); });
    return fetch(url, { method: "POST", body: body, credentials: "same-origin", headers: { accept: "application/json" } })
      .then(function (r) { if (!r.ok) throw new Error(r.status); return r; });
  }

  function failed() {
    var p = document.createElement("p");
    p.className = "flash error";
    p.textContent = "That change didn't save. Reloading…";
    list.parentNode.insertBefore(p, list);
    setTimeout(function () { location.reload(); }, 1200);
  }

  var saved = orderKey();
  function save() {
    var key = orderKey();
    if (key === saved) return;
    saved = key;
    post(saveUrl, rows().map(function (li) { return ["items", li.dataset.id]; })).catch(failed);
  }

  // Slide a row from where it was to where the DOM now puts it.
  function slide(el, fromTop) {
    var d = fromTop - el.offsetTop;
    if (!d) return;
    el.classList.remove("settling");
    el.style.transform = "translateY(" + d + "px)";
    el.offsetWidth; // reflow
    el.classList.add("settling");
    el.style.transform = "";
  }

  // ------------------------------------------------------------ dragging
  var drag = null;

  function pageY(e) { return e.clientY + window.scrollY; }

  function update() {
    if (!drag) return;
    var li = drag.li;
    var y = drag.lastClientY + window.scrollY;
    var dy = y - drag.startY;
    var mid = li.offsetTop + dy + li.offsetHeight / 2;
    var prev = draggable(li.previousElementSibling), next = draggable(li.nextElementSibling);
    // Move past a neighbour once the dragged row's middle crosses its middle.
    // Always move the neighbour, never the dragged row: taking the row out of
    // the DOM would drop its pointer capture and end the drag.
    if (next && mid > next.offsetTop + next.offsetHeight / 2) {
      var top = next.offsetTop, before = li.offsetTop;
      list.insertBefore(next, li);
      slide(next, top);
      drag.startY += li.offsetTop - before;
    } else if (prev && mid < prev.offsetTop + prev.offsetHeight / 2) {
      var ptop = prev.offsetTop, pbefore = li.offsetTop;
      list.insertBefore(prev, li.nextSibling);
      slide(prev, ptop);
      drag.startY += li.offsetTop - pbefore;
    }
    li.style.transform = "translateY(" + (y - drag.startY) + "px)";
  }

  // Bottom of the sticky header and selection bar, which cover the page top.
  function stickyBottom() {
    var b = 0;
    document.querySelectorAll(".top, .bulkbar").forEach(function (el) { b = Math.max(b, el.getBoundingClientRect().bottom); });
    return b;
  }

  // Scroll the page while the finger or pointer is near the top or bottom.
  function autoscroll() {
    if (!drag) return;
    var edge = 90, top = stickyBottom() + 60, cy = drag.lastClientY, h = window.innerHeight, v = 0;
    if (cy < top) v = -Math.min(18, (top - cy) / 4 + 2);
    else if (cy > h - edge) v = Math.min(18, (cy - (h - edge)) / 4 + 2);
    if (v) { window.scrollBy(0, v); update(); }
    drag.raf = requestAnimationFrame(autoscroll);
  }

  list.addEventListener("pointerdown", function (e) {
    var grip = e.target.closest && e.target.closest(".grip");
    if (!grip || drag || (e.pointerType === "mouse" && e.button !== 0)) return;
    var li = grip.closest("li");
    e.preventDefault();
    grip.setPointerCapture(e.pointerId);
    drag = { li: li, grip: grip, id: e.pointerId, startY: pageY(e), lastClientY: e.clientY };
    li.classList.remove("settling");
    li.classList.add("dragging");
    document.body.classList.add("is-dragging");
    if (navigator.vibrate && e.pointerType === "touch") navigator.vibrate(10);
    drag.raf = requestAnimationFrame(autoscroll);
  });

  list.addEventListener("pointermove", function (e) {
    if (!drag || e.pointerId !== drag.id) return;
    e.preventDefault();
    drag.lastClientY = e.clientY;
    update();
  });

  function end(e) {
    if (!drag || e.pointerId !== drag.id) return;
    var li = drag.li;
    cancelAnimationFrame(drag.raf);
    drag = null;
    document.body.classList.remove("is-dragging");
    li.classList.remove("dragging");
    li.classList.add("settling");
    li.style.transform = "";
    save();
  }
  list.addEventListener("pointerup", end);
  list.addEventListener("pointercancel", end);
  list.addEventListener("lostpointercapture", end);
  // iOS Safari still scrolls on touchmove unless it's cancelled here.
  list.addEventListener("touchmove", function (e) { if (drag) e.preventDefault(); }, { passive: false });

  // ------------------------------------------------------------ keyboard
  list.addEventListener("keydown", function (e) {
    var grip = e.target.closest && e.target.closest(".grip");
    if (!grip || (e.key !== "ArrowUp" && e.key !== "ArrowDown")) return;
    e.preventDefault();
    var li = grip.closest("li");
    var other = draggable(e.key === "ArrowUp" ? li.previousElementSibling : li.nextElementSibling);
    if (!other) return;
    var top = li.offsetTop, otop = other.offsetTop;
    // Move the neighbour so the focused handle stays put in the DOM.
    if (e.key === "ArrowUp") list.insertBefore(other, li.nextSibling);
    else list.insertBefore(other, li);
    slide(li, top);
    slide(other, otop);
    li.scrollIntoView({ block: "nearest" });
    save();
  });

  // ------------------------------------------------------------ star
  list.addEventListener("submit", function (e) {
    var form = e.target;
    if (!form.classList.contains("star-form")) return;
    e.preventDefault();
    var input = form.querySelector('input[name="on"]');
    var btn = form.querySelector("button.star");
    var on = input.value === "1";
    function show(state) {
      btn.classList.toggle("on", state);
      btn.textContent = state ? "★" : "☆";
      btn.setAttribute("aria-pressed", state ? "true" : "false");
      btn.title = state ? "Really want this (tap to unstar)" : "Mark as really want this";
      input.value = state ? "0" : "1";
    }
    show(on);
    btn.classList.remove("pop");
    if (on) { btn.offsetWidth; btn.classList.add("pop"); }
    post(form.action, [["on", on ? "1" : "0"]]).catch(function () { show(!on); failed(); });
  });
})();
