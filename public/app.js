// 機材貸出 フロントエンド（素の JavaScript・外部ライブラリなし）
// API から来た文字列は必ず textContent で入れる（innerHTML は使わない）。
(function () {
  "use strict";

  var STATUS_LABEL = {
    available: "貸出可能",
    lent: "貸出中",
    repair: "修理中",
    retired: "廃棄"
  };

  var SESSION_EXPIRED = "セッションが切れました。Discordでログインし直してください。";
  var NETWORK_ERROR = "通信に失敗しました。接続を確認して、もう一度お試しください。";
  var SERVER_ERROR = "サーバーでエラーが発生しました。時間をおいて、もう一度お試しください。";
  var LOAD_ERROR_SUFFIX = "通信状況を確認して、ページを再読み込みしてください。";

  var el = {};
  var state = {
    category: "",
    categoriesLoaded: false,
    items: null,       // 直近の機材一覧（読み込み失敗時は null）
    mine: [],          // 自分の貸出中
    mineLoanIds: {},   // 機材カードの「返却する」判定用（loan_id → true）
    listSeq: 0,        // 古い応答を捨てるための連番
    busy: false
  };
  var toastTimer = null;

  function $(id) {
    return document.getElementById(id);
  }

  function make(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  }

  function pad2(n) {
    return n < 10 ? "0" + n : String(n);
  }

  // "2026-12-04 06:30:00"（UTC）→ "12/4 15:30"（JST）。解釈できなければ空文字
  function formatJst(utc) {
    var m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(utc || "");
    if (!m) return "";
    var ms = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) + 9 * 60 * 60 * 1000;
    var d = new Date(ms);
    return (d.getUTCMonth() + 1) + "/" + d.getUTCDate() + " " +
      pad2(d.getUTCHours()) + ":" + pad2(d.getUTCMinutes());
  }

  // fetch の薄いラッパー。失敗時は status（通信失敗は null）と userMessage（日本語）を持つ Error を投げる
  function api(path, options) {
    var opts = options || {};
    var init = { method: opts.method || "GET", credentials: "same-origin", headers: {} };
    if (opts.body !== undefined) {
      init.headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(opts.body);
    }
    return fetch(path, init).then(
      function (res) {
        return res.json().then(
          function (data) { return { res: res, data: data }; },
          function () { return { res: res, data: null }; }
        );
      },
      function () {
        var netErr = new Error("network");
        netErr.status = null;
        netErr.userMessage = NETWORK_ERROR;
        throw netErr;
      }
    ).then(function (r) {
      if (r.res.ok) {
        if (r.data === null) {
          var badErr = new Error("invalid body");
          badErr.status = r.res.status;
          badErr.userMessage = SERVER_ERROR;
          throw badErr;
        }
        return r.data;
      }
      var err = new Error("HTTP " + r.res.status);
      err.status = r.res.status;
      err.userMessage = r.data && typeof r.data.error === "string" ? r.data.error : SERVER_ERROR;
      throw err;
    });
  }

  function isAuthError(e) {
    return !!e && e.status === 401;
  }

  function setStatus(node, text) {
    node.textContent = text || "";
    node.hidden = !text;
  }

  function showToast(text, kind) {
    el.toast.textContent = text;
    el.toast.className = "toast toast-" + (kind || "ok");
    el.toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      el.toast.hidden = true;
    }, kind === "error" ? 6000 : 3500);
  }

  function setBusy(on) {
    el.app.setAttribute("aria-busy", on ? "true" : "false");
    Array.prototype.forEach.call(el.app.querySelectorAll("button[data-action]"), function (b) {
      b.disabled = on;
    });
  }

  // 未ログイン表示に切り替え。message があれば理由を出す
  function showGuest(message) {
    state.items = null;
    state.mine = [];
    state.mineLoanIds = {};
    state.category = "";
    state.categoriesLoaded = false;
    state.listSeq++;
    state.busy = false;

    el.list.textContent = "";
    el.list.hidden = true;
    el.mineList.textContent = "";
    el.mineList.hidden = true;
    el.chips.textContent = "";
    setStatus(el.listStatus, "");
    setStatus(el.mineStatus, "");

    el.boot.hidden = true;
    el.userArea.hidden = true;
    el.userName.textContent = "";
    el.adminLink.hidden = true;
    el.app.hidden = true;
    el.guest.hidden = false;
    el.guestMessage.textContent = message || "";
    el.guestMessage.hidden = !message;
  }

  // ログイン後の表示に切り替えてデータを読み込む
  function showApp(me) {
    el.boot.hidden = true;
    el.guest.hidden = true;
    el.guestMessage.hidden = true;
    el.userArea.hidden = false;
    el.userName.textContent = me && me.name ? me.name + "さん" : "";
    // 管理リンクは管理者にだけ見せる（権限の判定は管理 API 側で行う）
    el.adminLink.hidden = !(me && me.is_admin);
    el.app.hidden = false;
    loadAll();
  }

  function loadAll() {
    if (!state.categoriesLoaded) loadCategories();
    loadMine();
    return loadEquipment();
  }

  function loadCategories() {
    return api("/api/categories").then(function (cats) {
      state.categoriesLoaded = true;
      renderChips(Array.isArray(cats) ? cats : []);
    }, function (e) {
      if (isAuthError(e)) return showGuest(SESSION_EXPIRED);
      renderChips([]);
      showToast("種類の一覧を読み込めませんでした。" + LOAD_ERROR_SUFFIX, "error");
    });
  }

  function loadEquipment() {
    var seq = ++state.listSeq;
    var path = "/api/equipment";
    if (state.category) path += "?category=" + encodeURIComponent(state.category);
    setStatus(el.listStatus, "読み込み中…");

    return api(path).then(function (items) {
      if (seq !== state.listSeq) return;
      state.items = Array.isArray(items) ? items : [];
      renderList();
    }, function (e) {
      if (seq !== state.listSeq) return;
      if (isAuthError(e)) return showGuest(SESSION_EXPIRED);
      state.items = null;
      el.list.textContent = "";
      el.list.hidden = true;
      setStatus(el.listStatus, "機材一覧を読み込めませんでした。" + LOAD_ERROR_SUFFIX);
    });
  }

  function loadMine() {
    setStatus(el.mineStatus, "読み込み中…");
    return api("/api/loans/mine").then(function (loans) {
      state.mine = Array.isArray(loans) ? loans : [];
      state.mineLoanIds = {};
      state.mine.forEach(function (loan) {
        state.mineLoanIds[loan.loan_id] = true;
      });
      renderMine();
      if (state.items) renderList();
    }, function (e) {
      if (isAuthError(e)) return showGuest(SESSION_EXPIRED);
      el.mineList.textContent = "";
      el.mineList.hidden = true;
      setStatus(el.mineStatus, "貸出中の機材を読み込めませんでした。" + LOAD_ERROR_SUFFIX);
    });
  }

  function renderChips(categories) {
    el.chips.textContent = "";
    [""].concat(categories).forEach(function (value) {
      var chip = make("button", "chip", value === "" ? "すべて" : value);
      chip.type = "button";
      chip.dataset.category = value;
      chip.setAttribute("aria-pressed", String(value === state.category));
      el.chips.appendChild(chip);
    });
  }

  function selectCategory(value) {
    if (value === state.category) return;
    state.category = value;
    Array.prototype.forEach.call(el.chips.children, function (chip) {
      chip.setAttribute("aria-pressed", String(chip.dataset.category === value));
    });
    loadEquipment();
  }

  // 状態は色ではなく形と文字で示す（形は CSS で描く。フォントに無い字形を使わないため）
  function badge(status) {
    var node = make("span", "badge badge-" + status);
    var mark = make("span", "badge-mark mark-" + status);
    mark.setAttribute("aria-hidden", "true");
    node.appendChild(mark);
    node.appendChild(document.createTextNode(STATUS_LABEL[status] || status));
    return node;
  }

  function addFact(list, label, value) {
    if (value === null || value === undefined || value === "") return;
    list.appendChild(make("dt", "", label));
    list.appendChild(make("dd", "", String(value)));
  }

  function returnButton(loanId, name) {
    var b = make("button", "btn btn-ghost", "返却する");
    b.type = "button";
    b.setAttribute("aria-label", name + "を返却する");
    b.dataset.action = "return";
    b.dataset.loanId = String(loanId);
    b.dataset.name = name;
    return b;
  }

  function actionButton(item) {
    if (item.status === "available") {
      var b = make("button", "btn btn-primary", "借りる");
      b.type = "button";
      b.setAttribute("aria-label", item.name + "を借りる");
      b.dataset.action = "borrow";
      b.dataset.equipmentId = item.id;
      b.dataset.name = item.name;
      return b;
    }
    if (item.loan_id && state.mineLoanIds[item.loan_id]) {
      return returnButton(item.loan_id, item.name);
    }
    return null;
  }

  // 写真なしの枠（ファインダーの四隅。四隅のうち2つは疑似要素、残りは下の span）
  function photoNone() {
    var box = make("div", "card-photo card-photo-none");
    box.appendChild(make("span", "corner corner-tr"));
    box.appendChild(make("span", "corner corner-bl"));
    box.appendChild(document.createTextNode("写真なし"));
    return box;
  }

  // 機材の画像（カード上部）。読み込みに失敗したら写真なしの枠に差し替え、壊れた表示を残さない
  function cardImage(item) {
    var img = make("img", "card-image");
    img.alt = item.name + "の写真";
    img.loading = "lazy";
    img.addEventListener("error", function () {
      img.replaceWith(photoNone());
    });
    img.src = "/api/equipment/" + encodeURIComponent(item.id) + "/image";
    return img;
  }

  function buildCard(item) {
    var li = make("li", "card card-" + item.status);

    li.appendChild(item.has_image ? cardImage(item) : photoNone());

    var body = make("div", "card-body");

    var head = make("div", "card-head");
    head.appendChild(make("h3", "card-name", item.name));
    head.appendChild(badge(item.status));
    body.appendChild(head);

    var facts = make("dl", "facts");
    addFact(facts, "ID", item.id);
    addFact(facts, "種類", item.category);
    body.appendChild(facts);

    if (item.status === "lent") {
      var when = formatJst(item.borrowed_at);
      var text = (item.borrower_name || "部員") + "さんが貸出中" + (when ? "（" + when + "）" : "");
      body.appendChild(make("p", "lent-info", text));
    }
    if (item.note) body.appendChild(make("p", "note", item.note));

    var action = actionButton(item);
    if (action) body.appendChild(action);

    li.appendChild(body);
    return li;
  }

  function renderList() {
    var items = state.items || [];
    el.list.textContent = "";

    if (!items.length) {
      el.list.hidden = true;
      setStatus(el.listStatus, state.category
        ? "「" + state.category + "」の機材はまだ登録されていません。「すべて」を選ぶと全体を表示します。"
        : "機材はまだ登録されていません。");
      return;
    }

    setStatus(el.listStatus, "");
    items.forEach(function (item) {
      el.list.appendChild(buildCard(item));
    });
    el.list.hidden = false;
  }

  function renderMine() {
    el.mineList.textContent = "";

    if (!state.mine.length) {
      el.mineList.hidden = true;
      setStatus(el.mineStatus, "借りている機材はありません。下の一覧で「借りる」を押すと、ここに表示されます。");
      return;
    }

    setStatus(el.mineStatus, "");
    state.mine.forEach(function (loan) {
      var li = make("li", "row");
      var text = make("div", "row-text");
      text.appendChild(make("p", "row-name", loan.equipment_name));
      text.appendChild(make("p", "row-meta", "種類: " + loan.category));
      text.appendChild(make("p", "row-meta", "借りた日時: " + formatJst(loan.borrowed_at)));
      li.appendChild(text);
      li.appendChild(returnButton(loan.loan_id, loan.equipment_name));
      el.mineList.appendChild(li);
    });
    el.mineList.hidden = false;
  }

  // 借りる・返却は成功時に一覧と自分の貸出を読み直す。失敗時は API の error 文面をそのまま出す
  function runAction(path, body, successText) {
    if (state.busy) return;
    state.busy = true;
    setBusy(true);

    api(path, { method: "POST", body: body }).then(function () {
      showToast(successText, "ok");
      // 再読み込みが終わるまで busy を保ち、古いボタンからの二重送信を防ぐ。
      return loadAll();
    }, function (e) {
      if (isAuthError(e)) return showGuest(SESSION_EXPIRED);
      showToast(e.userMessage, "error");
    }).then(function () {
      state.busy = false;
      setBusy(false);
    });
  }

  function onAppClick(e) {
    var btn = e.target.closest ? e.target.closest("button[data-action]") : null;
    if (!btn || btn.disabled) return;

    if (btn.dataset.action === "borrow") {
      runAction("/api/loans", { equipment_id: btn.dataset.equipmentId },
        "「" + btn.dataset.name + "」を借りました。");
    } else if (btn.dataset.action === "return") {
      runAction("/api/loans/" + encodeURIComponent(btn.dataset.loanId) + "/return", undefined,
        "「" + btn.dataset.name + "」を返却しました。");
    }
  }

  function logout() {
    if (state.busy) return;
    api("/auth/logout", { method: "POST" }).then(function () {
      showGuest("");
    }, function (e) {
      if (isAuthError(e)) return showGuest("");
      showToast("ログアウトできませんでした。" + LOAD_ERROR_SUFFIX, "error");
    });
  }

  function init() {
    el.boot = $("boot");
    el.guest = $("view-guest");
    el.guestMessage = $("guest-message");
    el.app = $("view-app");
    el.userArea = $("user-area");
    el.userName = $("user-name");
    el.adminLink = $("admin-link");
    el.logout = $("logout-btn");
    el.chips = $("chips");
    el.listStatus = $("list-status");
    el.list = $("equipment-list");
    el.mineStatus = $("mine-status");
    el.mineList = $("mine-list");
    el.toast = $("toast");

    el.logout.addEventListener("click", logout);
    el.app.addEventListener("click", onAppClick);
    el.chips.addEventListener("click", function (e) {
      var chip = e.target.closest ? e.target.closest("button.chip") : null;
      if (chip) selectCategory(chip.dataset.category);
    });

    api("/api/me").then(function (me) {
      showApp(me);
    }, function (e) {
      if (isAuthError(e)) return showGuest("");
      showApp(null);
      showToast("ログイン状態を確認できませんでした。" + LOAD_ERROR_SUFFIX, "error");
    });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
