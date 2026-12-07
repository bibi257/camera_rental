// プルダウン（select）の自作リスト。
// ブラウザ標準の選択肢の一覧（ポップアップ）は CSS で見た目を変えられないため、
// select を見えなくして値の置き場に残し、代わりのボタンと選択肢の一覧を出す（datepicker.js と同じ考え方）。
// ・値・change イベントは元の select のまま（admin.js は今までどおり読める）
// ・admin.js が value を書き換えた、選択肢を作り直した、フォームを reset した、のどれでも表示が追従する
// ・後から追加された select（一覧の再描画など）も自動で置き換える。select が取り除かれたら一覧も消す
// ・キーボード: ↑↓ で移動、Home/End、Enter/Space で決定、Esc で閉じる
(function () {
  "use strict";

  var valueDesc = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value");
  var uid = 0;
  var openUi = null; // 開いている一覧（同時に開くのは 1 つ）

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  function enhance(select) {
    if (select._customSelect || select.multiple) return;
    var id = "sel" + ++uid;
    var field = select.closest("label");
    var caption = field ? field.querySelector("span") : null;
    if (caption && !caption.id) caption.id = id + "-caption";

    select.classList.add("visually-hidden");
    select.tabIndex = -1;
    select.setAttribute("aria-hidden", "true");

    var wrap = el("div", "select-wrap");
    var button = el("button", "select-button");
    button.type = "button";
    button.id = id + "-button";
    button.setAttribute("aria-haspopup", "listbox");
    button.setAttribute("aria-expanded", "false");
    button.setAttribute("aria-controls", id + "-list");
    var labelledBy = (caption ? caption.id + " " : "") + button.id;
    var extra = select.getAttribute("aria-label");
    if (extra) button.setAttribute("aria-label", extra);
    else button.setAttribute("aria-labelledby", labelledBy);
    var buttonText = el("span", "select-button-text");
    var icon = el("span", "select-button-icon");
    icon.setAttribute("aria-hidden", "true");
    button.appendChild(buttonText);
    button.appendChild(icon);

    var list = el("div", "select-list");
    list.id = id + "-list";
    list.hidden = true;
    list.tabIndex = -1;
    list.setAttribute("role", "listbox");
    if (extra) list.setAttribute("aria-label", extra);
    else if (caption) list.setAttribute("aria-labelledby", caption.id);

    wrap.appendChild(button);
    wrap.appendChild(list);
    select.insertAdjacentElement("afterend", wrap);
    // label の中に置くので、一覧の中のクリックで label が select を押したことにならないようにする
    wrap.addEventListener("click", function (e) {
      e.preventDefault();
    });

    var active = -1; // キーボードで指している選択肢（select.options の番号）

    function options() {
      return Array.prototype.slice.call(select.options);
    }

    function showValue() {
      var opt = select.options[select.selectedIndex];
      buttonText.textContent = opt ? opt.textContent : "";
      button.classList.toggle("is-empty", !opt || opt.value === "");
      button.disabled = select.disabled;
    }

    function setValue(index) {
      if (index === select.selectedIndex) return;
      select.selectedIndex = index;
      showValue();
      select.dispatchEvent(new Event("input", { bubbles: true }));
      select.dispatchEvent(new Event("change", { bubbles: true }));
    }

    // admin.js が value を書き換えたときも表示を合わせる
    Object.defineProperty(select, "value", {
      configurable: true,
      get: function () {
        return valueDesc.get.call(this);
      },
      set: function (v) {
        valueDesc.set.call(this, v);
        showValue();
      }
    });
    select.addEventListener("focus", function () {
      button.focus();
    });
    select.addEventListener("change", showValue);
    // 選択肢の作り直し・disabled の切り替え
    new MutationObserver(function () {
      showValue();
      if (!list.hidden) render();
    }).observe(select, { childList: true, subtree: true, attributes: true, attributeFilter: ["disabled"] });
    if (select.form) {
      select.form.addEventListener("reset", function () {
        setTimeout(showValue, 0);
      });
    }

    function optionId(i) {
      return id + "-opt" + i;
    }

    function addOption(parent, opt, i) {
      var item = el("div", "select-option");
      item.id = optionId(i);
      item.setAttribute("role", "option");
      item.dataset.index = String(i);
      item.setAttribute("aria-selected", String(i === select.selectedIndex));
      if (opt.disabled) item.setAttribute("aria-disabled", "true");
      var mark = el("span", "select-mark");
      mark.setAttribute("aria-hidden", "true");
      item.appendChild(mark);
      item.appendChild(el("span", "select-option-text", opt.textContent));
      parent.appendChild(item);
    }

    function render() {
      list.textContent = "";
      var i = 0;
      Array.prototype.forEach.call(select.children, function (child) {
        if (child.tagName === "OPTGROUP") {
          var group = el("div", "select-group");
          group.setAttribute("role", "group");
          var gid = id + "-g" + i;
          var head = el("div", "select-group-label", child.label);
          head.id = gid;
          head.setAttribute("aria-hidden", "true");
          group.setAttribute("aria-labelledby", gid);
          group.appendChild(head);
          Array.prototype.forEach.call(child.children, function (opt) {
            addOption(group, opt, i++);
          });
          list.appendChild(group);
        } else if (child.tagName === "OPTION") {
          addOption(list, child, i++);
        }
      });
      highlight(active);
    }

    function highlight(index) {
      var prev = list.querySelector(".is-active");
      if (prev) prev.classList.remove("is-active");
      active = index;
      var item = index >= 0 ? document.getElementById(optionId(index)) : null;
      if (item) {
        item.classList.add("is-active");
        list.setAttribute("aria-activedescendant", item.id);
        // 一覧の中で見える位置までスクロールする
        var top = item.offsetTop;
        var bottom = top + item.offsetHeight;
        if (top < list.scrollTop) list.scrollTop = top;
        else if (bottom > list.scrollTop + list.clientHeight) list.scrollTop = bottom - list.clientHeight;
      } else {
        list.removeAttribute("aria-activedescendant");
      }
    }

    // 押せる選択肢だけをたどる
    function step(from, dir) {
      var opts = options();
      for (var i = from + dir; i >= 0 && i < opts.length; i += dir) {
        if (!opts[i].disabled) return i;
      }
      return from;
    }

    // 下に入りきらなければ上に開く
    function place() {
      list.classList.remove("opens-up");
      var rect = button.getBoundingClientRect();
      var below = window.innerHeight - rect.bottom;
      if (below < Math.min(list.scrollHeight, 280) + 8 && rect.top > below) {
        list.classList.add("opens-up");
      }
    }

    function open() {
      if (button.disabled) return;
      if (openUi && openUi !== ui) openUi.close(false);
      active = select.selectedIndex;
      if (active < 0 || select.options[active].disabled) active = step(-1, 1);
      render();
      list.hidden = false;
      button.setAttribute("aria-expanded", "true");
      wrap.classList.add("is-open");
      place();
      highlight(active);
      list.focus();
      openUi = ui;
    }

    function close(focusButton) {
      if (list.hidden) return;
      list.hidden = true;
      button.setAttribute("aria-expanded", "false");
      wrap.classList.remove("is-open");
      if (openUi === ui) openUi = null;
      if (focusButton) button.focus();
    }

    function choose(index) {
      var opt = select.options[index];
      if (!opt || opt.disabled) return;
      close(true);
      setValue(index);
    }

    button.addEventListener("click", function () {
      if (list.hidden) open();
      else close(false);
    });

    // label の文字部分などを押すと、label の働きで隠した select にクリックが転送される。
    // そのとき標準のプルダウンが出ないよう止め、代わりに自作の一覧を開く（開いていたら閉じる）。
    select.addEventListener("mousedown", function (e) {
      e.preventDefault();
    });
    select.addEventListener("click", function (e) {
      e.preventDefault();
      if (list.hidden) open();
      else close(false);
    });

    button.addEventListener("keydown", function (e) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        open();
      }
    });

    list.addEventListener("click", function (e) {
      var item = e.target.closest(".select-option");
      if (item) choose(Number(item.dataset.index));
    });

    list.addEventListener("mousemove", function (e) {
      var item = e.target.closest(".select-option");
      if (item && item.getAttribute("aria-disabled") !== "true") highlight(Number(item.dataset.index));
    });

    list.addEventListener("keydown", function (e) {
      var n = select.options.length;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation(); // シート（dialog）まで閉じない
        close(true);
      } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        highlight(step(active, e.key === "ArrowDown" ? 1 : -1));
      } else if (e.key === "Home") {
        e.preventDefault();
        highlight(step(-1, 1));
      } else if (e.key === "End") {
        e.preventDefault();
        highlight(step(n, -1));
      } else if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        choose(active);
      } else if (e.key === "Tab") {
        close(false);
      }
    });

    // 一覧の外を押したら閉じる（決定はしない）
    list.addEventListener("focusout", function (e) {
      if (!wrap.contains(e.relatedTarget)) close(false);
    });

    var ui = { close: close, wrap: wrap, field: field };
    select._customSelect = ui;
    showValue();
  }

  function enhanceIn(root) {
    if (root.tagName === "SELECT") return enhance(root);
    if (root.querySelectorAll) Array.prototype.forEach.call(root.querySelectorAll("select"), enhance);
  }

  // select が取り除かれたら（テキスト入力への差し替えなど）、代わりのボタンと一覧も消す
  function teardownIn(root) {
    var selects = root.tagName === "SELECT" ? [root] : root.querySelectorAll ? root.querySelectorAll("select") : [];
    Array.prototype.forEach.call(selects, function (select) {
      var ui = select._customSelect;
      if (!ui || select.isConnected) return;
      ui.close(false);
      ui.wrap.remove();
    });
  }

  document.addEventListener("pointerdown", function (e) {
    if (!openUi) return;
    // 開いている select の label 内（文字部分など）は、後の click で開閉を決めるので閉じない
    if (openUi.wrap.contains(e.target)) return;
    if (openUi.field && openUi.field.contains(e.target)) return;
    openUi.close(false);
  });

  new MutationObserver(function (records) {
    records.forEach(function (r) {
      Array.prototype.forEach.call(r.removedNodes, function (node) {
        if (node.nodeType === 1) teardownIn(node);
      });
      Array.prototype.forEach.call(r.addedNodes, function (node) {
        if (node.nodeType === 1) enhanceIn(node);
      });
    });
  }).observe(document.body, { childList: true, subtree: true });

  enhanceIn(document.body);
})();
