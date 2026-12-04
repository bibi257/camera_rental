// 機材貸出 フロントエンド（素の JavaScript・外部ライブラリなし）
// API から来た文字列は必ず textContent で入れる（innerHTML は使わない）。
(function () {
  "use strict";

  var STATUS_LABEL = {
    available: "貸出可能",
    lent: "貸出中",
    overdue: "返却超過",
    repair: "修理中",
    retired: "廃棄"
  };

  var SESSION_EXPIRED = "セッションが切れました。Discordでログインし直してください。";
  var NETWORK_ERROR = "通信に失敗しました。接続を確認して、もう一度お試しください。";
  var SERVER_ERROR = "サーバーでエラーが発生しました。時間をおいて、もう一度お試しください。";
  var LOAD_ERROR_SUFFIX = "通信状況を確認して、ページを再読み込みしてください。";

  var MAX_ITEMS = 10;      // 一度に借りられる点数（API と同じ）
  var MAX_DAYS = 30;       // 返却日は今日から 30 日以内
  var DEFAULT_DAYS = 7;    // 返却日の既定値
  var NOTE_MAX = 200;      // 備考の字数
  var DAY_MS = 24 * 60 * 60 * 1000;
  var WEEKDAYS = ["日", "月", "火", "水", "木", "金", "土"];
  // 「今日」は Asia/Tokyo の暦日。sv-SE の書式は YYYY-MM-DD になる。
  var JST_DAY = new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Asia/Tokyo", year: "numeric", month: "2-digit", day: "2-digit"
  });

  var el = {};
  var loanDueField = null;   // 貸出シートの返却日（bindDueField の戻り値）
  var dueSheetField = null;  // 返却日変更シートの返却日
  var state = {
    category: "",
    categoriesLoaded: false,
    items: null,       // 直近の機材一覧（読み込み失敗時は null）
    mine: [],          // 自分の貸出中
    mineLoanIds: {},   // 機材カードの「返却する」判定用（loan_id → true）
    selected: [],      // 選択中の機材 [{ id, name }]。種類を切り替えても保持する
    loanFailures: {},  // 直近の 409 の失敗（機材 ID → failure）
    opener: null,      // シートを開いたボタン（閉じたら戻す）
    dueLoanId: null,   // 返却日変更シートの対象
    dueName: "",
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

  // YYYY-MM-DD を UTC 0 時のミリ秒にする（不正なら NaN）。日付の計算はこの値だけで行い、端末の時刻帯に依存させない
  function ymdToMs(ymd) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd || "");
    return m ? Date.UTC(+m[1], +m[2] - 1, +m[3]) : NaN;
  }

  function jstToday() {
    return JST_DAY.format(new Date());
  }

  function addDays(ymd, days) {
    return new Date(ymdToMs(ymd) + days * DAY_MS).toISOString().slice(0, 10);
  }

  // from から to までの日数（to - from）
  function dayDiff(from, to) {
    return Math.round((ymdToMs(to) - ymdToMs(from)) / DAY_MS);
  }

  // "2026-12-10" → "12/10(水)"（API の表示形式と同じ。月と日は 0 埋めしない）
  function formatDueLabel(ymd) {
    var ms = ymdToMs(ymd);
    if (isNaN(ms)) return ymd || "";
    var d = new Date(ms);
    return (d.getUTCMonth() + 1) + "/" + d.getUTCDate() + "(" + WEEKDAYS[d.getUTCDay()] + ")";
  }

  // fetch の薄いラッパー。失敗時は status（通信失敗は null）・userMessage（日本語）・data（応答の JSON）を持つ Error を投げる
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
      err.data = r.data;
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
    if (el.loanSheet.open) el.loanSheet.close();
    if (el.dueSheet.open) el.dueSheet.close();
    state.items = null;
    state.mine = [];
    state.mineLoanIds = {};
    state.category = "";
    state.categoriesLoaded = false;
    state.selected = [];
    state.loanFailures = {};
    state.dueLoanId = null;
    state.listSeq++;
    state.busy = false;

    el.list.textContent = "";
    el.list.hidden = true;
    el.mineList.textContent = "";
    el.mineList.hidden = true;
    el.chips.textContent = "";
    setStatus(el.listStatus, "");
    setStatus(el.mineStatus, "");
    updateBar();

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
      pruneSelection(state.items);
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

  // ---------- 選択（複数選択） ----------

  function isSelected(id) {
    return state.selected.some(function (s) { return s.id === id; });
  }

  function removeSelected(id) {
    state.selected = state.selected.filter(function (s) { return s.id !== id; });
    delete state.loanFailures[id];
  }

  // 一覧の再読み込みで貸出中になった機材は選択から外す（見えている分だけ判定する）
  function pruneSelection(items) {
    var status = {};
    items.forEach(function (item) { status[item.id] = item.status; });
    var before = state.selected.length;
    state.selected = state.selected.filter(function (s) {
      return !Object.prototype.hasOwnProperty.call(status, s.id) || status[s.id] === "available";
    });
    if (state.selected.length !== before) {
      updateBar();
      if (el.loanSheet.open) renderLoanItems();
      showToast("貸出中になった機材を選択から外しました。", "ok");
    }
  }

  // 画面下の固定バー（1 点以上選ぶと出る）
  function updateBar() {
    var n = state.selected.length;
    var hadFocus = el.selectBar.contains(document.activeElement);
    el.selectBar.hidden = n === 0;
    document.body.classList.toggle("has-selection", n > 0);
    el.selectCount.textContent = n + "点を選択中";
    // 隠れたボタンにフォーカスが残るとフォーカスが失われるので、一覧の見出しへ移す
    if (n === 0 && hadFocus) el.listHeading.focus();
  }

  // 一覧のトグルと枠の表示を選択状態に合わせる（カードは作り直さない）
  function syncSelectionUI() {
    Array.prototype.forEach.call(el.list.querySelectorAll("button.pick"), function (b) {
      var on = isSelected(b.dataset.equipmentId);
      b.setAttribute("aria-pressed", String(on));
      b.parentNode.classList.toggle("is-selected", on);
    });
  }

  // ---------- 一覧・自分の貸出の描画 ----------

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

  // 自分の貸出の返却日の変更・設定（小さいシートで PATCH を呼ぶ）
  function dueButton(loan) {
    var hasDue = loan.due_date !== null && loan.due_date !== undefined;
    var b = make("button", "btn btn-ghost", hasDue ? "返却日を変更" : "返却日を設定");
    b.type = "button";
    b.setAttribute("aria-label", loan.equipment_name + "の" + (hasDue ? "返却日を変更" : "返却日を設定"));
    b.dataset.action = "due";
    b.dataset.loanId = String(loan.loan_id);
    b.dataset.name = loan.equipment_name;
    b.dataset.due = hasDue ? loan.due_date : "";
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

  // 選択トグル（カード右上・44px）。ラベルは ID を含めて固定し、状態は aria-pressed で伝える
  function pickButton(item) {
    var b = make("button", "pick");
    b.type = "button";
    b.setAttribute("aria-label", item.id + " を選ぶ");
    b.setAttribute("aria-pressed", String(isSelected(item.id)));
    b.dataset.action = "pick";
    b.dataset.equipmentId = item.id;
    b.dataset.name = item.name;
    var mark = make("span", "pick-mark");
    mark.setAttribute("aria-hidden", "true");
    b.appendChild(mark);
    return b;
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

  // 貸出中・返却超過の一行説明。返却予定日を併記する（超過は超過日数も）
  function lentText(item) {
    var who = (item.borrower_name || "部員") + "さん";
    if (item.due_date === null || item.due_date === undefined) return who + "が貸出中（返却日未設定）";
    if (item.status === "overdue") {
      return who + "が返却超過・" + formatDueLabel(item.due_date) + " 返却予定（" +
        dayDiff(item.due_date, jstToday()) + "日超過）";
    }
    return who + "が貸出中・" + formatDueLabel(item.due_date) + " 返却予定";
  }

  function buildCard(item) {
    var li = make("li", "card card-" + item.status);
    if (isSelected(item.id)) li.classList.add("is-selected");

    li.appendChild(item.has_image ? cardImage(item) : photoNone());
    if (item.status === "available") li.appendChild(pickButton(item));

    var body = make("div", "card-body");

    var head = make("div", "card-head");
    head.appendChild(make("h3", "card-name", item.name));
    head.appendChild(badge(item.status));
    body.appendChild(head);

    var facts = make("dl", "facts");
    addFact(facts, "ID", item.id);
    addFact(facts, "種類", item.category);
    body.appendChild(facts);

    if (item.status === "lent" || item.status === "overdue") {
      body.appendChild(make("p", "lent-info", lentText(item)));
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

  // 残り日数の表示（設計書 §3.2）。超過は印を併記する
  function dueLine(loan) {
    var p = make("p", "row-due");
    if (loan.due_date === null || loan.due_date === undefined) {
      p.textContent = "返却日未設定";
      return p;
    }
    var days = loan.days_left;
    var remain;
    if (days < 0) remain = (-days) + "日超過";
    else if (days === 0) remain = "今日まで";
    else if (days === 1) remain = "明日まで";
    else remain = "あと" + days + "日";
    if (days < 0) {
      var mark = make("span", "badge-mark mark-overdue");
      mark.setAttribute("aria-hidden", "true");
      p.appendChild(mark);
    }
    p.appendChild(document.createTextNode("返却日 " + formatDueLabel(loan.due_date) + "・" + remain));
    return p;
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
      if (loan.note) text.appendChild(make("p", "row-meta", "備考: " + loan.note));
      text.appendChild(dueLine(loan));
      li.appendChild(text);

      var actions = make("div", "row-actions");
      actions.appendChild(returnButton(loan.loan_id, loan.equipment_name));
      actions.appendChild(dueButton(loan));
      li.appendChild(actions);
      el.mineList.appendChild(li);
    });
    el.mineList.hidden = false;
  }

  // 返却は成功時に一覧と自分の貸出を読み直す。失敗時は API の error 文面をそのまま出す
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

  // ---------- 返却日（シートの共通部品） ----------

  // 日付の検査。問題があれば理由の文字列、なければ空文字
  function dueProblem(value) {
    if (!value) return "返却日を入れてください。";
    var today = jstToday();
    if (value < today || value > addDays(today, MAX_DAYS)) {
      return "返却日は今日から30日以内で選んでください。";
    }
    return "";
  }

  // 日付の下に出す案内（問題があればそれを出す）
  function dueHint(value) {
    var problem = dueProblem(value);
    if (problem) return problem;
    var n = dayDiff(jstToday(), value);
    return formatDueLabel(value) + "まで（" + (n === 0 ? "今日" : n + "日後") + "）";
  }

  // 日付入力・案内・チップを結ぶ。戻り値の set で値を入れる（チップと 409 の提案から使う）
  function bindDueField(input, hint, quick, errorBox) {
    function refresh() {
      hint.textContent = dueHint(input.value);
    }
    function set(value) {
      input.value = value;
      refresh();
      setStatus(errorBox, "");
    }
    input.addEventListener("input", function () {
      refresh();
      setStatus(errorBox, "");
    });
    quick.addEventListener("click", function (e) {
      var b = e.target.closest ? e.target.closest("button[data-days]") : null;
      if (b) set(addDays(jstToday(), Number(b.dataset.days)));
    });
    return { set: set };
  }

  // 閉じたら開いたボタンへフォーカスを戻す（そのボタンが無くなっていれば一覧の見出し）
  function canFocus(node) {
    return !!node && document.body.contains(node) && !node.closest("[hidden]");
  }

  function onSheetClosed() {
    var opener = state.opener;
    state.opener = null;
    if (canFocus(opener)) opener.focus();
    else if (canFocus(el.listHeading)) el.listHeading.focus();
  }

  function focusIfLost() {
    var active = document.activeElement;
    if (active === document.body || !canFocus(active)) el.listHeading.focus();
  }

  // ---------- 貸出の詳細シート（今日借りる） ----------

  function updateNoteCount() {
    el.loanNoteCount.textContent = "残り " + (NOTE_MAX - el.loanNote.value.length) + " 字";
  }

  function openLoanSheet(opener) {
    if (state.busy || !state.selected.length || el.loanSheet.open) return;
    state.opener = opener || null;
    state.loanFailures = {};
    var today = jstToday();
    el.loanDue.min = today;
    el.loanDue.max = addDays(today, MAX_DAYS);
    loanDueField.set(addDays(today, DEFAULT_DAYS));
    el.loanNote.value = "";
    updateNoteCount();
    setStatus(el.loanError, "");
    renderLoanItems();
    el.loanSheet.showModal();
    el.loanTitle.focus();
  }

  // 選択中の機材の一覧。失敗があれば行ごとに理由と対処を出す
  function renderLoanItems() {
    el.loanItems.textContent = "";
    state.selected.forEach(function (s) {
      var li = make("li", "sheet-item");

      var row = make("div", "sheet-item-row");
      var text = make("div", "");
      text.appendChild(make("p", "row-name", s.name));
      text.appendChild(make("p", "row-meta", s.id));
      row.appendChild(text);
      var remove = make("button", "btn btn-ghost remove-btn", "×");
      remove.type = "button";
      remove.setAttribute("aria-label", s.id + " を外す");
      remove.dataset.role = "remove";
      remove.dataset.equipmentId = s.id;
      row.appendChild(remove);
      li.appendChild(row);

      var failure = state.loanFailures[s.id];
      if (failure) {
        li.appendChild(make("p", "sheet-item-fail", "借りられません。" + failure.message));
        var actions = make("div", "sheet-item-actions");
        var drop = make("button", "btn btn-ghost", "この機材を外す");
        drop.type = "button";
        drop.dataset.role = "remove";
        drop.dataset.equipmentId = s.id;
        actions.appendChild(drop);
        if (failure.latest_due_date) {
          var suggest = make("button", "btn btn-ghost",
            "返却日を" + formatDueLabel(failure.latest_due_date) + "に変える");
          suggest.type = "button";
          suggest.dataset.role = "suggest";
          suggest.dataset.due = failure.latest_due_date;
          actions.appendChild(suggest);
        }
        li.appendChild(actions);
      }
      el.loanItems.appendChild(li);
    });

    var n = state.selected.length;
    el.loanSubmit.textContent = n + "点を借りる";
    el.loanSubmit.disabled = state.busy || n === 0;
  }

  function onLoanItemsClick(e) {
    var b = e.target.closest ? e.target.closest("button[data-role]") : null;
    if (!b || state.busy) return;
    if (b.dataset.role === "remove") {
      var wasFocused = document.activeElement === b;
      removeSelected(b.dataset.equipmentId);
      syncSelectionUI();
      updateBar();
      if (!state.selected.length) {
        el.loanSheet.close();
        return;
      }
      renderLoanItems();
      if (wasFocused) el.loanSubmit.focus();
    } else if (b.dataset.role === "suggest") {
      loanDueField.set(b.dataset.due);
    }
  }

  function submitLoan(e) {
    e.preventDefault();
    if (state.busy || !state.selected.length) return;

    var due = el.loanDue.value;
    var problem = dueProblem(due);
    if (problem) {
      setStatus(el.loanError, problem);
      el.loanDue.focus();
      return;
    }

    var ids = state.selected.map(function (s) { return s.id; });
    var note = el.loanNote.value.trim();
    state.busy = true;
    state.loanFailures = {};
    el.loanSubmit.disabled = true;
    setStatus(el.loanError, "");

    api("/api/loans", {
      method: "POST",
      body: { equipment_ids: ids, due_date: due, note: note || null }
    }).then(function () {
      state.selected = [];
      el.loanSheet.close();  // フォーカスは onSheetClosed で戻す
      updateBar();
      syncSelectionUI();
      showToast(ids.length + "点を借りました（返却 " + formatDueLabel(due) + "）", "ok");
      return loadAll().then(focusIfLost);
    }, function (err) {
      if (isAuthError(err)) {
        el.loanSheet.close();
        return showGuest(SESSION_EXPIRED);
      }
      // 409: 何も貸出されていない。シートは閉じず、失敗した機材の行に理由を出す
      if (err.status === 409 && err.data && Array.isArray(err.data.failures)) {
        err.data.failures.forEach(function (f) {
          state.loanFailures[f.equipment_id] = f;
        });
        setStatus(el.loanError, "借りられない機材があります。まだ何も借りていません。");
        renderLoanItems();
        return;
      }
      setStatus(el.loanError, err.userMessage);
    }).then(function () {
      state.busy = false;
      renderLoanItems();
    });
  }

  // ---------- 返却日の変更・設定シート（自分の貸出） ----------

  function openDueSheet(opener) {
    if (state.busy || el.dueSheet.open) return;
    var due = opener.dataset.due || "";
    var today = jstToday();
    state.opener = opener;
    state.dueLoanId = opener.dataset.loanId;
    state.dueName = opener.dataset.name || "";
    el.dueTitle.textContent = due ? "返却日を変更" : "返却日を設定";
    el.dueTarget.textContent = state.dueName + " の貸出";
    el.dueSubmit.textContent = due ? "返却日を変更する" : "返却日を設定する";
    el.dueInput.min = today;
    el.dueInput.max = addDays(today, MAX_DAYS);
    dueSheetField.set(due && due >= today ? due : addDays(today, DEFAULT_DAYS));
    el.dueSuggest.hidden = true;
    setStatus(el.dueError, "");
    el.dueSheet.showModal();
    el.dueTitle.focus();
  }

  function submitDue(e) {
    e.preventDefault();
    if (state.busy || !state.dueLoanId) return;

    var due = el.dueInput.value;
    var problem = dueProblem(due);
    if (problem) {
      setStatus(el.dueError, problem);
      el.dueInput.focus();
      return;
    }

    var loanId = state.dueLoanId;
    var name = state.dueName;
    state.busy = true;
    el.dueSubmit.disabled = true;
    setStatus(el.dueError, "");
    el.dueSuggest.hidden = true;

    api("/api/loans/" + encodeURIComponent(loanId), {
      method: "PATCH",
      body: { due_date: due }
    }).then(function () {
      el.dueSheet.close();
      showToast("「" + name + "」の返却日を" + formatDueLabel(due) + "にしました。", "ok");
      return loadAll().then(focusIfLost);
    }, function (err) {
      if (isAuthError(err)) {
        el.dueSheet.close();
        return showGuest(SESSION_EXPIRED);
      }
      setStatus(el.dueError, err.userMessage);
      var latest = err.data && err.data.latest_due_date;
      if (err.status === 409 && latest) {
        el.dueSuggest.textContent = "返却日を" + formatDueLabel(latest) + "に変える";
        el.dueSuggest.dataset.due = latest;
        el.dueSuggest.hidden = false;
      }
    }).then(function () {
      state.busy = false;
      el.dueSubmit.disabled = false;
    });
  }

  // ---------- 操作の受け口 ----------

  // 借りる・返却・選択・返却日は、ボタンの data-action で振り分ける
  function onAppClick(e) {
    var btn = e.target.closest ? e.target.closest("button[data-action]") : null;
    if (!btn || btn.disabled) return;
    // 送信中は「借りる」と選択の切り替えを受け付けない（応答が別の選択に混ざるのを防ぐ）
    if (state.busy && (btn.dataset.action === "borrow" || btn.dataset.action === "pick")) return;

    if (btn.dataset.action === "borrow") {
      // 「借りる」は、その 1 点だけを選んだ状態で詳細シートを開く
      state.selected = [{ id: btn.dataset.equipmentId, name: btn.dataset.name }];
      state.loanFailures = {};
      syncSelectionUI();
      updateBar();
      openLoanSheet(btn);
    } else if (btn.dataset.action === "pick") {
      var id = btn.dataset.equipmentId;
      if (isSelected(id)) {
        removeSelected(id);
      } else if (state.selected.length >= MAX_ITEMS) {
        showToast("一度に選べるのは" + MAX_ITEMS + "点までです。", "error");
        return;
      } else {
        state.selected.push({ id: id, name: btn.dataset.name });
      }
      syncSelectionUI();
      updateBar();
    } else if (btn.dataset.action === "return") {
      runAction("/api/loans/" + encodeURIComponent(btn.dataset.loanId) + "/return", undefined,
        "「" + btn.dataset.name + "」を返却しました。");
    } else if (btn.dataset.action === "due") {
      openDueSheet(btn);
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
    el.listHeading = $("list-heading");
    el.listStatus = $("list-status");
    el.list = $("equipment-list");
    el.mineStatus = $("mine-status");
    el.mineList = $("mine-list");
    el.toast = $("toast");

    el.selectBar = $("select-bar");
    el.selectCount = $("select-count");
    el.selectClear = $("select-clear-btn");
    el.selectOpen = $("select-open-btn");

    el.loanSheet = $("loan-sheet");
    el.loanForm = $("loan-form");
    el.loanTitle = $("loan-sheet-title");
    el.loanClose = $("loan-close-btn");
    el.loanError = $("loan-error");
    el.loanItems = $("loan-items");
    el.loanDue = $("loan-due");
    el.loanDueHint = $("loan-due-hint");
    el.loanQuick = $("loan-quick");
    el.loanNote = $("loan-note");
    el.loanNoteCount = $("loan-note-count");
    el.loanSubmit = $("loan-submit-btn");

    el.dueSheet = $("due-sheet");
    el.dueForm = $("due-form");
    el.dueTitle = $("due-sheet-title");
    el.dueTarget = $("due-target");
    el.dueClose = $("due-close-btn");
    el.dueError = $("due-error");
    el.dueInput = $("due-input");
    el.dueHint = $("due-hint");
    el.dueQuick = $("due-quick");
    el.dueSuggest = $("due-suggest-btn");
    el.dueSubmit = $("due-submit-btn");

    loanDueField = bindDueField(el.loanDue, el.loanDueHint, el.loanQuick, el.loanError);
    dueSheetField = bindDueField(el.dueInput, el.dueHint, el.dueQuick, el.dueError);

    el.logout.addEventListener("click", logout);
    el.app.addEventListener("click", onAppClick);
    el.chips.addEventListener("click", function (e) {
      var chip = e.target.closest ? e.target.closest("button.chip") : null;
      if (chip) selectCategory(chip.dataset.category);
    });

    el.selectClear.addEventListener("click", function () {
      if (state.busy) return;
      state.selected = [];
      state.loanFailures = {};
      syncSelectionUI();
      updateBar();
    });
    el.selectOpen.addEventListener("click", function () {
      openLoanSheet(el.selectOpen);
    });

    el.loanSheet.addEventListener("close", onSheetClosed);
    // 送信中は Esc でも閉じさせない（応答が返ってから閉じる）
    el.loanSheet.addEventListener("cancel", function (e) {
      if (state.busy) e.preventDefault();
    });
    el.loanClose.addEventListener("click", function () {
      if (!state.busy) el.loanSheet.close();
    });
    el.loanForm.addEventListener("submit", submitLoan);
    el.loanNote.addEventListener("input", updateNoteCount);
    el.loanItems.addEventListener("click", onLoanItemsClick);

    el.dueSheet.addEventListener("close", onSheetClosed);
    el.dueSheet.addEventListener("cancel", function (e) {
      if (state.busy) e.preventDefault();
    });
    el.dueClose.addEventListener("click", function () {
      if (!state.busy) el.dueSheet.close();
    });
    el.dueForm.addEventListener("submit", submitDue);
    el.dueSuggest.addEventListener("click", function () {
      dueSheetField.set(el.dueSuggest.dataset.due);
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
