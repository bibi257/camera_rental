// 日付欄の自作カレンダー。
// ブラウザ標準のカレンダー（ポップアップ）は CSS で見た目を変えられないため、
// input[type="date"] を見えなくして値の置き場に残し、代わりのボタンとカレンダーを出す。
// ・値・min・max・input / change イベントは元の input のまま（app.js は今までどおり読める）
// ・app.js が value を書き換えたら、ボタンの表示も追従する
// ・選べる範囲は input の min / max。外の日は押せない
(function () {
  "use strict";

  var WEEK = ["日", "月", "火", "水", "木", "金", "土"];
  var valueDesc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
  var uid = 0;

  function pad(n) {
    return (n < 10 ? "0" : "") + n;
  }

  // "YYYY-MM-DD" ⇔ 年月日（時差の影響を受けないよう UTC で扱う）
  function parse(ymd) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd || "");
    return m ? new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])) : null;
  }

  function fmt(d) {
    return d.getUTCFullYear() + "-" + pad(d.getUTCMonth() + 1) + "-" + pad(d.getUTCDate());
  }

  function addDays(d, n) {
    return new Date(d.getTime() + n * 86400000);
  }

  // 日本時間の今日
  function today() {
    var now = new Date(Date.now() + 9 * 3600000);
    return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  }

  function label(d) {
    return d.getUTCMonth() + 1 + "/" + d.getUTCDate() + "(" + WEEK[d.getUTCDay()] + ")";
  }

  function longLabel(d) {
    return d.getUTCFullYear() + "年" + (d.getUTCMonth() + 1) + "月" + d.getUTCDate() + "日(" + WEEK[d.getUTCDay()] + ")";
  }

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  function enhance(input) {
    var id = "dp" + ++uid;
    var field = input.closest("label") || input.parentNode;
    var caption = field.querySelector("span");
    if (caption && !caption.id) caption.id = id + "-caption";
    var clearable = input.hasAttribute("data-clearable");

    // 元の input は見えなくして、キーボードでも止まらないようにする（focus() されたらボタンへ渡す）
    input.classList.add("visually-hidden");
    input.tabIndex = -1;
    input.setAttribute("aria-hidden", "true");

    var button = el("button", "date-button");
    button.type = "button";
    button.id = id + "-button";
    button.setAttribute("aria-expanded", "false");
    button.setAttribute("aria-controls", id + "-cal");
    button.setAttribute("aria-labelledby", (caption ? caption.id + " " : "") + button.id);
    var describedBy = input.getAttribute("aria-describedby");
    if (describedBy) button.setAttribute("aria-describedby", describedBy);
    var buttonText = el("span", "date-button-text");
    button.appendChild(buttonText);
    button.appendChild(el("span", "date-button-icon"));
    button.lastChild.setAttribute("aria-hidden", "true");

    var cal = el("div", "cal");
    cal.id = id + "-cal";
    cal.hidden = true;
    cal.setAttribute("role", "group");
    cal.setAttribute("aria-label", (caption ? caption.textContent : "日付") + "のカレンダー");

    field.insertAdjacentElement("afterend", cal);
    field.insertAdjacentElement("afterend", button);

    var view = null;   // 表示している月の1日
    var cursor = null; // キーボードで動かす日

    function current() {
      return parse(valueDesc.get.call(input));
    }

    function bounds() {
      return { min: parse(input.min), max: parse(input.max) };
    }

    function inRange(d) {
      var b = bounds();
      return (!b.min || d >= b.min) && (!b.max || d <= b.max);
    }

    function showValue() {
      var d = current();
      buttonText.textContent = d ? label(d) : "日付を選ぶ";
      button.classList.toggle("is-empty", !d);
    }

    function setValue(d) {
      input.value = d ? fmt(d) : "";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new Event("change", { bubbles: true }));
    }

    // app.js が value を書き換えたときも表示を合わせる
    Object.defineProperty(input, "value", {
      configurable: true,
      get: function () {
        return valueDesc.get.call(this);
      },
      set: function (v) {
        valueDesc.set.call(this, v);
        showValue();
      }
    });
    input.addEventListener("focus", function () {
      button.focus();
    });

    function render() {
      cal.textContent = "";
      var y = view.getUTCFullYear();
      var m = view.getUTCMonth();
      var b = bounds();
      var sel = current();
      var t = today();

      var head = el("div", "cal-head");
      var prev = el("button", "cal-nav", "‹");
      prev.type = "button";
      prev.dataset.nav = "prev";
      prev.setAttribute("aria-label", "前の月");
      var lastOfPrev = addDays(view, -1);
      prev.disabled = !!b.min && lastOfPrev < b.min;
      var title = el("p", "cal-title", y + "年" + (m + 1) + "月");
      title.setAttribute("aria-live", "polite");
      var next = el("button", "cal-nav", "›");
      next.type = "button";
      next.dataset.nav = "next";
      next.setAttribute("aria-label", "次の月");
      var firstOfNext = new Date(Date.UTC(y, m + 1, 1));
      next.disabled = !!b.max && firstOfNext > b.max;
      prev.addEventListener("click", function () {
        move(new Date(Date.UTC(y, m - 1, 1)), "prev");
      });
      next.addEventListener("click", function () {
        move(firstOfNext, "next");
      });
      head.appendChild(prev);
      head.appendChild(title);
      head.appendChild(next);
      cal.appendChild(head);

      var grid = el("div", "cal-grid");
      WEEK.forEach(function (w) {
        var h = el("span", "cal-week", w);
        h.setAttribute("aria-hidden", "true");
        grid.appendChild(h);
      });
      for (var i = 0; i < view.getUTCDay(); i++) grid.appendChild(el("span", "cal-blank"));
      var days = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
      for (var day = 1; day <= days; day++) {
        var d = new Date(Date.UTC(y, m, day));
        var cell = el("button", "cal-day", String(day));
        cell.type = "button";
        cell.dataset.date = fmt(d);
        cell.setAttribute("aria-label", longLabel(d));
        cell.tabIndex = fmt(d) === fmt(cursor) ? 0 : -1;
        if (!inRange(d)) cell.setAttribute("aria-disabled", "true");
        if (sel && fmt(d) === fmt(sel)) cell.setAttribute("aria-pressed", "true");
        if (fmt(d) === fmt(t)) cell.setAttribute("aria-current", "date");
        grid.appendChild(cell);
      }
      cal.appendChild(grid);

      var foot = el("div", "cal-foot");
      if (inRange(t)) {
        var todayBtn = el("button", "cal-text", "今日");
        todayBtn.type = "button";
        todayBtn.addEventListener("click", function () {
          pick(t);
        });
        foot.appendChild(todayBtn);
      }
      if (clearable) {
        var clear = el("button", "cal-text", "空欄にする");
        clear.type = "button";
        clear.addEventListener("click", function () {
          setValue(null);
          close(true);
        });
        foot.appendChild(clear);
      }
      var shut = el("button", "cal-text cal-close", "閉じる");
      shut.type = "button";
      shut.addEventListener("click", function () {
        close(true);
      });
      foot.appendChild(shut);
      cal.appendChild(foot);
    }

    // 表示する月を変える。focusTarget が true なら選んでいる日に、"prev"/"next" なら押した月送りボタンへ戻す
    function move(d, focusTarget) {
      if (focusTarget === true) {
        cursor = d;
      } else {
        // 月を送ったら、カーソルはその月の同じ日（なければ月末）に
        var last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
        cursor = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), Math.min(cursor.getUTCDate(), last)));
      }
      view = new Date(Date.UTC(cursor.getUTCFullYear(), cursor.getUTCMonth(), 1));
      render();
      if (focusTarget === "prev" || focusTarget === "next") {
        var nav = cal.querySelector('.cal-nav[data-nav="' + focusTarget + '"]');
        if (nav && !nav.disabled) {
          nav.focus();
          return;
        }
        // 端の月で押せなくなったら、選択中の日へ移す
        var fallback = cal.querySelector('[data-date="' + fmt(cursor) + '"]');
        if (fallback) fallback.focus();
      } else if (focusTarget === true) {
        var target = cal.querySelector('[data-date="' + fmt(cursor) + '"]');
        if (target) target.focus();
      }
    }

    function pick(d) {
      if (!inRange(d)) return;
      setValue(d);
      close(true);
    }

    function open() {
      var b = bounds();
      cursor = current() || today();
      if (b.min && cursor < b.min) cursor = b.min;
      if (b.max && cursor > b.max) cursor = b.max;
      view = new Date(Date.UTC(cursor.getUTCFullYear(), cursor.getUTCMonth(), 1));
      render();
      cal.hidden = false;
      button.setAttribute("aria-expanded", "true");
      var target = cal.querySelector('[data-date="' + fmt(cursor) + '"]');
      if (target) target.focus();
    }

    function close(focusButton) {
      if (cal.hidden) return;
      cal.hidden = true;
      button.setAttribute("aria-expanded", "false");
      if (focusButton) button.focus();
    }

    button.addEventListener("click", function () {
      if (cal.hidden) open();
      else close(false);
    });

    cal.addEventListener("click", function (e) {
      var cell = e.target.closest(".cal-day");
      if (!cell || cell.getAttribute("aria-disabled") === "true") return;
      pick(parse(cell.dataset.date));
    });

    cal.addEventListener("keydown", function (e) {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation(); // シート（dialog）まで閉じない
        close(true);
        return;
      }
      if (!e.target.classList.contains("cal-day")) return;
      var step = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 }[e.key];
      var d = parse(e.target.dataset.date);
      if (step) {
        e.preventDefault();
        move(addDays(d, step), true);
      } else if (e.key === "PageUp" || e.key === "PageDown") {
        e.preventDefault();
        var mm = d.getUTCMonth() + (e.key === "PageUp" ? -1 : 1);
        var last = new Date(Date.UTC(d.getUTCFullYear(), mm + 1, 0)).getUTCDate();
        move(new Date(Date.UTC(d.getUTCFullYear(), mm, Math.min(d.getUTCDate(), last))), true);
      } else if (e.key === "Home" || e.key === "End") {
        e.preventDefault();
        move(addDays(d, e.key === "Home" ? -d.getUTCDay() : 6 - d.getUTCDay()), true);
      }
    });

    // シートを閉じたらカレンダーも畳む。カレンダーが開いている間の cancel（Esc）はカレンダーだけ閉じる
    var dialog = input.closest("dialog");
    if (dialog) {
      dialog.addEventListener("cancel", function (e) {
        if (!cal.hidden) {
          e.preventDefault();
          close(true);
        }
      });
      dialog.addEventListener("close", function () {
        close(false);
      });
    }

    showValue();
  }

  Array.prototype.forEach.call(document.querySelectorAll('input[type="date"]'), enhance);
})();
