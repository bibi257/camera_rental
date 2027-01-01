// 機材貸出 フロントエンド（素の JavaScript・外部ライブラリなし）
// API から来た文字列は必ず textContent で入れる（innerHTML は使わない）。
(function () {
  "use strict";

  var STATUS_LABEL = {
    available: "貸出可能",
    lent: "貸出中",
    overdue: "返却超過",
    reserved: "予約あり",
    repair: "修理中",
    retired: "廃棄"
  };

  var SESSION_EXPIRED = "セッションが切れました。Discord でログインし直してください。";
  var NETWORK_ERROR = "通信に失敗しました。接続を確認して、もう一度お試しください。";
  var SERVER_ERROR = "サーバーでエラーが発生しました。時間をおいて、もう一度お試しください。";
  var LOAD_ERROR_SUFFIX = "通信状況を確認して、ページを再読み込みしてください。";

  var MAX_ITEMS = 10;          // 一度に借りられる点数（API と同じ）
  var MAX_DAYS = 30;           // 返却日は借りる日（今日、予約なら借りる日）から 30 日以内
  var MAX_RESERVE_AHEAD = 60;  // 予約の借りる日は明日から 60 日先まで
  var DEFAULT_DAYS = 7;        // 返却日の既定値（借りる日から 7 日後）
  var NOTE_MAX = 200;          // 備考の字数
  var DAY_MS = 24 * 60 * 60 * 1000;
  var WEEKDAYS = ["日", "月", "火", "水", "木", "金", "土"];
  // 選べる機材の状態。修理中・廃棄は選べない（予約もできない）
  var SELECTABLE = { available: true, lent: true, overdue: true, reserved: true };
  // 「今日」は Asia/Tokyo の暦日。sv-SE の書式は YYYY-MM-DD になる。
  var JST_DAY = new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Asia/Tokyo", year: "numeric", month: "2-digit", day: "2-digit"
  });

  var el = {};
  var dueSheetField = null;  // 返却日変更シートの返却日（bindDueField の戻り値）
  var state = {
    meId: null,        // ログイン中の部員 ID（自分が作った一時的な機材の判定用）
    category: "",
    categoriesLoaded: false,
    items: null,       // 直近の機材一覧（読み込み失敗時は null）
    mine: [],          // 自分の貸出中
    mineLoanIds: {},   // 機材カードの「返却する」判定用（loan_id → true）
    reservations: [],  // 自分の有効な予約
    selected: [],      // 選択中の機材 [{ id, name, status }]。種類を切り替えても保持する
    loanFailures: {},  // 直近の 409 の失敗（機材 ID → failure）
    loanDueTouched: false, // 貸出シートの返却日を手で変えたら true（以後、借りる日に追随させない）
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

  // "2026-12-10" → "12/10"（曜日なし。取り消しの確認などに使う）
  function formatMonthDay(ymd) {
    var ms = ymdToMs(ymd);
    if (isNaN(ms)) return ymd || "";
    var d = new Date(ms);
    return (d.getUTCMonth() + 1) + "/" + d.getUTCDate();
  }

  // 期間の表示。1 日だけなら 1 つの日付にまとめる（"12/12(金)〜12/14(日)"）
  function periodLabel(start, end) {
    return start === end ? formatDueLabel(start) : formatDueLabel(start) + "〜" + formatDueLabel(end);
  }

  // 500 番台のとき、全画面のメンテナンスページに切り替える（一度だけ。開いているシートは閉じる）
  var maintenanceShown = false;
  function showMaintenance() {
    if (maintenanceShown) return;
    maintenanceShown = true;
    Array.prototype.forEach.call(document.querySelectorAll("dialog[open]"), function (d) {
      d.close();
    });
    el.maint.hidden = false;
    el.maintReload.focus();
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
        if (res.status >= 500) showMaintenance();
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

  // 読み込み（GET）の失敗のうち、アカウント自体が使えないもの。401 はセッション切れ、
  // 403 は一時停止・削除（理由はサーバーの文面）。ログイン画面に出す文面を返し、それ以外は null。
  // 403 は操作（返却など）では「他人の貸出」などの意味にもなるので、読み込みの失敗にだけ使う。
  function accountErrorMessage(e) {
    if (!e) return null;
    if (e.status === 401) return SESSION_EXPIRED;
    if (e.status === 403) return e.userMessage || SESSION_EXPIRED;
    return null;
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

  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  // ボタンに送信中の印を付けて fn（API 呼び出し）を待つ。成功時は完了の印を約0.5秒見せてから結果を返す。
  // 完了の印は外す（ボタンが残る貸出・返却日のシートで、次に開いたとき押せなくならないように）
  async function withFeedback(btn, fn) {
    if (!btn) return fn();
    btn.classList.add("is-busy");
    try {
      var result = await fn();
      btn.classList.remove("is-busy");
      btn.classList.add("is-done");
      await sleep(480);
      btn.classList.remove("is-done");
      return result;
    } catch (err) {
      btn.classList.remove("is-busy");
      btn.classList.remove("is-done");
      throw err;
    }
  }

  // 未ログイン表示に切り替え。message があれば理由を出す
  function showGuest(message) {
    Array.prototype.forEach.call(document.querySelectorAll("dialog[open]"), function (d) {
      d.close();
    });
    state.items = null;
    state.mine = [];
    state.mineLoanIds = {};
    state.reservations = [];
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
    el.resList.textContent = "";
    el.resList.hidden = true;
    el.chips.textContent = "";
    setStatus(el.listStatus, "");
    setStatus(el.mineStatus, "");
    setStatus(el.resStatus, "");
    updateBar();

    el.boot.hidden = true;
    el.userArea.hidden = true;
    el.userName.textContent = "";
    el.adminLink.hidden = true;
    el.app.hidden = true;
    el.guest.hidden = false;
    el.guestMessage.textContent = message || "";
    el.guestMessage.hidden = !message;
    refreshDevLogin();
  }

  // プレビュー用の仮ログイン。サーバーが有効と答えたとき（200）だけボタンを出す。404・通信失敗は何もしない
  function refreshDevLogin() {
    var box = $("dev-login-box");
    if (!box) return;
    box.hidden = true;
    fetch("/auth/dev-login", { credentials: "same-origin" }).then(function (res) {
      if (res.ok) box.hidden = false;
    }, function () {});
  }

  function devLogin(role) {
    api("/auth/dev-login", { method: "POST", body: { role: role } }).then(function () {
      location.reload();
    }, function (e) {
      showToast(e.userMessage || "仮ログインできませんでした。", "error");
    });
  }

  // ログイン後の表示に切り替えてデータを読み込む
  function showApp(me) {
    el.boot.hidden = true;
    el.guest.hidden = true;
    el.guestMessage.hidden = true;
    el.userArea.hidden = false;
    el.userName.textContent = me && me.name ? me.name + "さん" : "";
    state.meId = me && typeof me.id === "number" ? me.id : null;
    // 管理リンクは管理者にだけ見せる（権限の判定は管理 API 側で行う）
    el.adminLink.hidden = !(me && me.is_admin);
    el.app.hidden = false;
    loadAll();
  }

  function loadAll() {
    if (!state.categoriesLoaded) loadCategories();
    loadMine();
    loadReservations();
    return loadEquipment();
  }

  function loadCategories() {
    return api("/api/categories").then(function (cats) {
      state.categoriesLoaded = true;
      renderChips(Array.isArray(cats) ? cats : []);
    }, function (e) {
      if (accountErrorMessage(e)) return showGuest(accountErrorMessage(e));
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
      if (accountErrorMessage(e)) return showGuest(accountErrorMessage(e));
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
      if (accountErrorMessage(e)) return showGuest(accountErrorMessage(e));
      el.mineList.textContent = "";
      el.mineList.hidden = true;
      setStatus(el.mineStatus, "貸出中の機材を読み込めませんでした。" + LOAD_ERROR_SUFFIX);
    });
  }

  function loadReservations() {
    setStatus(el.resStatus, "読み込み中…");
    return api("/api/reservations/mine").then(function (rows) {
      state.reservations = Array.isArray(rows) ? rows : [];
      renderReservations();
    }, function (e) {
      if (accountErrorMessage(e)) return showGuest(accountErrorMessage(e));
      el.resList.textContent = "";
      el.resList.hidden = true;
      setStatus(el.resStatus, "予約を読み込めませんでした。" + LOAD_ERROR_SUFFIX);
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

  function selectable(status) {
    return SELECTABLE[status] === true;
  }

  function isSelected(id) {
    return state.selected.some(function (s) { return s.id === id; });
  }

  function removeSelected(id) {
    state.selected = state.selected.filter(function (s) { return s.id !== id; });
    delete state.loanFailures[id];
  }

  // 選択の付け外し（選択ボタンとカードのタップの両方から使う）。上限超過はトーストのみ
  function togglePick(id, name, status) {
    if (isSelected(id)) {
      removeSelected(id);
    } else if (state.selected.length >= MAX_ITEMS) {
      showToast("一度に選べるのは" + MAX_ITEMS + "点までです。", "error");
      return;
    } else {
      var item = itemById(id);
      state.selected.push({
        id: id,
        name: name,
        status: status,
        next_reservation: item ? item.next_reservation || null : null
      });
    }
    syncSelectionUI();
    updateBar();
  }

  function itemById(id) {
    var items = state.items || [];
    for (var i = 0; i < items.length; i++) {
      if (items[i].id === id) return items[i];
    }
    return null;
  }

  // 一覧の再読み込みで状態が変わった機材を反映する。修理中・廃棄になった機材は選択から外す。
  // 貸出中・予約ありの機材は選んだままにする（予約の対象になるため）。
  function pruneSelection(items) {
    var byId = {};
    items.forEach(function (item) { byId[item.id] = item; });
    var before = state.selected.length;
    state.selected = state.selected.filter(function (s) {
      var item = byId[s.id];
      return !item || (selectable(item.status) && !item.restricted);
    });
    state.selected.forEach(function (s) {
      var item = byId[s.id];
      if (item) {
        s.name = item.name;
        s.status = item.status;
        s.next_reservation = item.next_reservation || null;
      }
    });
    if (state.selected.length !== before) {
      updateBar();
      showToast("選べなくなった機材を選択から外しました。", "ok");
    }
    if (el.loanSheet.open) refreshLoanSheet();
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

  // 一覧の枠と「選ぶ」ボタンの表示を選択状態に合わせる（カードは作り直さない）
  function syncSelectionUI() {
    Array.prototype.forEach.call(el.list.querySelectorAll("li.is-selectable"), function (card) {
      var selected = isSelected(card.dataset.equipmentId);
      card.classList.toggle("is-selected", selected);
      var btn = card.querySelector('button[data-action="pick"]');
      if (btn) {
        btn.setAttribute("aria-pressed", selected ? "true" : "false");
        btn.textContent = selected ? "選択中" : "選ぶ";
      }
    });
  }

  // ---------- 一時的な機材（部員が作る。種類は「その他」に固定） ----------

  function openTempSheet(opener) {
    if (state.busy || el.tempSheet.open) return;
    state.opener = opener || null;
    el.tempForm.reset();
    setStatus(el.tempError, "");
    el.tempSheet.showModal();
    el.tempName.focus();
  }

  // シートの送信失敗を通知する。送信中にシートが閉じてしまった場合でも理由が見えるようトーストにも出す
  function reportSheetError(sheet, errorNode, message) {
    setStatus(errorNode, message);
    if (!sheet.open) showToast(message, "error");
  }

  // 登録できたら一覧を読み直し、作った機材だけの貸出シートをそのまま開く（「1点だけ借りる」と同じ流れ）
  function submitTemp(e) {
    e.preventDefault();
    if (state.busy) return;

    var name = el.tempName.value.trim();
    if (!name) {
      setStatus(el.tempError, "名前を入力してください。");
      el.tempName.focus();
      return;
    }
    var note = el.tempNote.value.trim();

    state.busy = true;
    setStatus(el.tempError, "");
    withFeedback(el.tempSubmit, function () {
      return api("/api/equipment/temporary", { method: "POST", body: { name: name, note: note } });
    }).then(function (item) {
      state.busy = false;
      el.tempSheet.close();
      showToast("「" + item.name + "」を登録しました。", "ok");
      return loadEquipment().then(function () {
        // 「1点だけ借りる」と同じく、その 1 点だけを選んだ状態で貸出シートを開く。やめても機材は残る
        state.selected = [{ id: item.id, name: item.name, status: "available", next_reservation: null }];
        state.loanFailures = {};
        syncSelectionUI();
        updateBar();
        openLoanSheet(el.tempOpen);
      });
    }, function (err) {
      state.busy = false;
      if (isAuthError(err)) return showGuest(SESSION_EXPIRED);
      reportSheetError(el.tempSheet, el.tempError, err.userMessage || SERVER_ERROR);
    });
  }

  // 自分が作った一時的な機材を削除する（サーバーで作成者か管理者か、貸出・予約がないかを確認する）
  function deleteTemp(btn) {
    if (state.busy) return;
    var name = btn.dataset.name;
    if (!window.confirm("「" + name + "」を削除します。よろしいですか？")) return;

    var id = btn.dataset.equipmentId;
    state.busy = true;
    setBusy(true);
    withFeedback(btn, function () {
      return api("/api/equipment/temporary/" + encodeURIComponent(id), { method: "DELETE" });
    }).then(function () {
      removeSelected(id);
      showToast("「" + name + "」を削除しました。", "ok");
      return loadAll();
    }, function (e) {
      if (isAuthError(e)) return showGuest(SESSION_EXPIRED);
      showToast(e.userMessage, "error");
    }).then(function () {
      state.busy = false;
      setBusy(false);
    });
  }

  // 「一時」の印（機材カードの名前の横）
  function tempTag() {
    var tag = make("span", "badge badge-temp", "一時");
    tag.title = "一時的な機材（部員が登録した機材）";
    return tag;
  }

  // 削除ボタン。自分が作った一時的な機材で、貸出中でも予約ありでもないものだけ出す
  function deleteButton(item) {
    if (!item.temporary || item.created_by !== state.meId) return null;
    if (item.loan_id !== null || item.next_reservation !== null) return null;
    var b = make("button", "btn btn-ghost", "削除");
    b.type = "button";
    b.setAttribute("aria-label", item.name + "を削除");
    b.dataset.action = "delete-temp";
    b.dataset.equipmentId = item.id;
    b.dataset.name = item.name;
    return b;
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
    if (item.status === "available" && !item.restricted) {
      var b = make("button", "btn btn-primary", "1点だけ借りる");
      b.type = "button";
      b.setAttribute("aria-label", item.name + "を借りる");
      b.dataset.action = "borrow";
      b.dataset.equipmentId = item.id;
      b.dataset.name = item.name;
      b.dataset.status = item.status;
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

  // 次の予約の一行説明（予約中なら「予約中」、それ以外は「次の予約」）
  function nextText(item) {
    var n = item.next_reservation;
    var who = n.mine ? "あなた" : (n.member_name || "部員") + "さん";
    var label = item.status === "reserved" ? "予約中 " : "次の予約 ";
    return label + periodLabel(n.start_date, n.end_date) + "（" + who + "）";
  }

  function buildCard(item) {
    var li = make("li", "card card-" + item.status);
    if (isSelected(item.id)) li.classList.add("is-selected");

    li.appendChild(item.has_image ? cardImage(item) : photoNone());
    if (selectable(item.status) && !item.restricted) {
      // カードのタップで選ぶ。選択に必要な値はカード自身の dataset に持たせる
      li.classList.add("is-selectable");
      li.dataset.equipmentId = item.id;
      li.dataset.name = item.name;
      li.dataset.status = item.status;
    }

    var body = make("div", "card-body");

    var head = make("div", "card-head");
    var cardName = make("h3", "card-name", item.name);
    if (item.temporary) cardName.appendChild(tempTag());
    head.appendChild(cardName);
    // 貸出禁止の機材は「貸出可能」と出さない（破線の判子で「借りられません」）
    if (item.restricted && item.status === "available") {
      var stamp = badge("restricted");
      stamp.lastChild.textContent = "借りられません";
      head.appendChild(stamp);
    } else {
      head.appendChild(badge(item.status));
    }
    body.appendChild(head);

    var facts = make("dl", "facts");
    addFact(facts, "ID", item.id);
    addFact(facts, "種類", item.category);
    if (item.reference_url) {
      // 参照ページは新しいタブで開く（rel で遷移元の参照を切る）
      var ref = make("a", "", "参照ページ ↗");
      ref.href = item.reference_url;
      ref.target = "_blank";
      ref.rel = "noopener noreferrer";
      facts.appendChild(make("dt", "", "参照"));
      var refValue = make("dd");
      refValue.appendChild(ref);
      facts.appendChild(refValue);
    }
    body.appendChild(facts);

    if (item.status === "lent" || item.status === "overdue") {
      var lentInfo = make("p", "lent-info", lentText(item));
      // 貸出中（超過でない）は、返却までの日数を段階色の丸で示す
      if (item.status === "lent" && item.due_date !== null && item.due_date !== undefined) {
        var left = dayDiff(jstToday(), item.due_date);
        var lentDot = make("span", "due-dot " + (left >= 4 ? "due-dot-far" : left >= 2 ? "due-dot-near" : "due-dot-soon"));
        lentDot.setAttribute("aria-hidden", "true");
        lentInfo.prepend(lentDot);
      }
      body.appendChild(lentInfo);
      if (item.loan_note) body.appendChild(make("p", "note", "備考: " + item.loan_note));
    }
    if (item.next_reservation) {
      body.appendChild(make("p", "next-info", nextText(item)));
    }
    if (item.note) body.appendChild(make("p", "note", item.note));
    // 管理者がこの部員に貸出禁止を設定した機材。借りる・予約するの操作を出さない
    if (item.restricted) {
      body.appendChild(make("p", "restricted-info", "あなたは借りられない設定です（管理者に確認してください）"));
    }

    var action = actionButton(item);
    if (action) body.appendChild(action);
    if (selectable(item.status) && !item.restricted) {
      var selected = isSelected(item.id);
      var pick = make("button", "btn btn-ghost pick-btn", selected ? "選択中" : "選ぶ");
      pick.type = "button";
      pick.setAttribute("aria-pressed", selected ? "true" : "false");
      pick.setAttribute("aria-label", item.name + "を選ぶ");
      pick.dataset.action = "pick";
      pick.dataset.equipmentId = item.id;
      pick.dataset.name = item.name;
      pick.dataset.status = item.status;
      body.appendChild(pick);
    }
    var remove = deleteButton(item);
    if (remove) body.appendChild(remove);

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
    } else {
      // 返却までの日数を段階色の丸で示す（余裕=緑／近づく=黄／差し迫る=橙）
      var dot = make("span", "due-dot " + (days >= 4 ? "due-dot-far" : days >= 2 ? "due-dot-near" : "due-dot-soon"));
      dot.setAttribute("aria-hidden", "true");
      p.appendChild(dot);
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

  // 自分の予約。受け取りは開始日から有効（それ以前は開始日を案内する）。取り消しは確認つき。
  // 無効のボタンには data-action を付けない（一括の無効化で再び有効にならないように）。
  function renderReservations() {
    el.resList.textContent = "";

    if (!state.reservations.length) {
      el.resList.hidden = true;
      setStatus(el.resStatus, "予約はありません。借りる日を未来の日付にすると、ここに表示されます。");
      return;
    }

    setStatus(el.resStatus, "");
    state.reservations.forEach(function (r) {
      var period = periodLabel(r.start_date, r.end_date);
      var li = make("li", "row");
      var text = make("div", "row-text");
      text.appendChild(make("p", "row-name", r.equipment_name));
      text.appendChild(make("p", "row-meta", "種類: " + r.category));
      text.appendChild(make("p", "row-due", period));
      if (r.note) text.appendChild(make("p", "row-meta", "備考: " + r.note));
      if (!r.can_pickup) {
        text.appendChild(make("p", "row-meta", formatDueLabel(r.start_date) + "から受け取れます"));
      }
      li.appendChild(text);

      var actions = make("div", "row-actions");
      var pick = make("button", "btn btn-primary", "受け取る");
      pick.type = "button";
      pick.setAttribute("aria-label", r.equipment_name + "を受け取る");
      pick.disabled = !r.can_pickup;
      if (r.can_pickup) {
        pick.dataset.action = "pickup";
        pick.dataset.reservationId = String(r.reservation_id);
        pick.dataset.name = r.equipment_name;
        pick.dataset.due = r.end_date;
      }
      actions.appendChild(pick);

      var cancel = make("button", "btn btn-ghost", "取り消す");
      cancel.type = "button";
      cancel.setAttribute("aria-label", r.equipment_name + "の予約を取り消す");
      cancel.dataset.action = "cancel-res";
      cancel.dataset.reservationId = String(r.reservation_id);
      cancel.dataset.name = r.equipment_name;
      cancel.dataset.period = formatMonthDay(r.start_date) +
        (r.start_date === r.end_date ? "" : "〜" + formatMonthDay(r.end_date));
      actions.appendChild(cancel);

      li.appendChild(actions);
      el.resList.appendChild(li);
    });
    el.resList.hidden = false;
  }

  // 返却・受け取り・予約の取り消しは成功時に一覧と自分の状態を読み直す。失敗時は API の error 文面をそのまま出す
  function runAction(path, body, successText, btn) {
    if (state.busy) return;
    state.busy = true;
    setBusy(true);

    withFeedback(btn, function () {
      return api(path, { method: "POST", body: body });
    }).then(function () {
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

  // 日付の検査。問題があれば理由の文字列、なければ空文字（返却日変更シート用）
  function dueProblem(value) {
    if (!value) return "返却日を指定してください。";
    var today = jstToday();
    if (value < today || value > addDays(today, MAX_DAYS)) {
      return "返却日は今日から 30 日以内で選んでください。";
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

  // ---------- 貸出・予約の詳細シート ----------
  // 借りる日が空欄か今日なら即時の貸出。未来の日付を選ぶと予約になる。
  // 今借りられない機材（貸出中・返却超過・予約あり）だけが選ばれているときは、借りる日が未来の日付必須。

  function updateNoteCount() {
    el.loanNoteCount.textContent = "残り " + (NOTE_MAX - el.loanNote.value.length) + " 字";
  }

  // 選択中の機材がすべて「今は借りられない」か（予約のみ可）
  function onlyReservable() {
    return state.selected.length > 0 && state.selected.every(function (s) {
      return s.status !== "available";
    });
  }

  // 借りる日が未来なら予約。空欄・今日は即時貸出。
  function isReserveMode() {
    var start = el.loanStart.value;
    return !!start && start > jstToday();
  }

  // 返却日の下限（予約なら借りる日、即時なら今日）
  function loanFrom() {
    return isReserveMode() ? el.loanStart.value : jstToday();
  }

  // 借りる日の検査。問題があれば理由の文字列、なければ空文字
  function loanStartProblem(value) {
    if (!value) {
      return onlyReservable() ? "今借りられない機材があるため、借りる日に未来の日付を指定してください。" : "";
    }
    var today = jstToday();
    if (value < today) return "借りる日は今日以降で選んでください。";
    if (value > addDays(today, MAX_RESERVE_AHEAD)) {
      return "借りる日は今日から" + MAX_RESERVE_AHEAD + "日以内で選んでください。";
    }
    return "";
  }

  // 返却日の検査（借りる日からの最大 30 日）。問題があれば理由の文字列、なければ空文字
  function loanDueProblem(value) {
    if (!value) return "返却日を指定してください。";
    var reserve = isReserveMode();
    var from = loanFrom();
    if (value < from) {
      return reserve ? "返却日は借りる日以降で選んでください。" : "返却日は今日以降で選んでください。";
    }
    if (value > addDays(from, MAX_DAYS)) {
      return reserve
        ? "返却日は借りる日から 30 日以内で選んでください。"
        : "返却日は今日から 30 日以内で選んでください。";
    }
    return "";
  }

  // 返却日の案内
  function loanDueHint(value) {
    var problem = loanDueProblem(value);
    if (problem) return problem;
    var n = dayDiff(loanFrom(), value);
    var when = n === 0 ? (isReserveMode() ? "借りる日と同じ" : "今日") : n + "日後";
    return formatDueLabel(value) + "まで（" + when + "）";
  }

  // 選択中の機材のうち、借りる日より後に予約がある最初の日の前日（返却日の上限）。無ければ null
  function reservationCeiling(from) {
    var ceil = null;
    state.selected.forEach(function (s) {
      var item = itemById(s.id);
      var next = item ? item.next_reservation : s.next_reservation;
      if (!next || next.start_date <= from) return;
      var last = addDays(next.start_date, -1);
      if (ceil === null || last < ceil) ceil = last;
    });
    return ceil;
  }

  // 返却日の既定値: 借りる日から 7 日後。ただし後ろの予約の前日を超えない
  function defaultLoanDue() {
    var from = loanFrom();
    var due = addDays(from, DEFAULT_DAYS);
    var ceil = reservationCeiling(from);
    if (ceil !== null && due > ceil) due = ceil < from ? from : ceil;
    return due;
  }

  // 借りる日の案内（空欄なら即時の説明、未来なら予約の説明）
  function loanStartHint(value) {
    var problem = loanStartProblem(value);
    if (problem) return problem;
    if (!value) return "空欄のままなら今すぐ借ります。未来の日付を選ぶと予約になります。";
    if (value > jstToday()) return formatDueLabel(value) + "から予約します";
    return "今日借ります";
  }

  // 借りる日の下に出す注意（予約のみ・後ろの予約）。文字だけで組み立てる
  function renderLoanNotice(from, reserve) {
    var lines = [];
    if (onlyReservable()) {
      var names = state.selected.map(function (s) { return s.id; });
      lines.push(names.join("・") + " は今借りられないため、予約のみできます。借りる日を明日以降にしてください。");
    }
    if (!reserve) {
      state.selected.forEach(function (s) {
        var item = itemById(s.id);
        var next = item ? item.next_reservation : s.next_reservation;
        if (next && next.start_date > from) {
          lines.push(s.id + " は " + formatDueLabel(next.start_date) + " から予約あり（" +
            formatDueLabel(addDays(next.start_date, -1)) + " まで借りられます）");
        }
      });
    }
    el.loanNotice.textContent = "";
    lines.forEach(function (text) {
      el.loanNotice.appendChild(make("p", "", text));
    });
    el.loanNotice.hidden = lines.length === 0;
  }

  // シートの表示をすべて今の入力に合わせる（借りる日・返却日・送信ボタン・機材の一覧）
  function refreshLoanSheet() {
    var today = jstToday();
    var reserve = isReserveMode();
    var from = loanFrom();

    el.loanStart.min = today;
    el.loanStart.max = addDays(today, MAX_RESERVE_AHEAD);
    el.loanStartHint.textContent = loanStartHint(el.loanStart.value);

    el.loanDue.min = from;
    el.loanDue.max = addDays(from, MAX_DAYS);
    el.loanDueHint.textContent = loanDueHint(el.loanDue.value);

    renderLoanNotice(from, reserve);
    renderLoanItems();

    var n = state.selected.length;
    el.loanSubmit.textContent = n + (reserve ? "点予約する" : "点借りる");
    el.loanSubmit.disabled = state.busy || n === 0;
  }

  // 借りる日を変えたとき、返却日を追随させる（手で変えた後は追随させない）
  function onLoanStartChanged() {
    setStatus(el.loanError, "");
    if (!state.loanDueTouched) el.loanDue.value = defaultLoanDue();
    refreshLoanSheet();
  }

  function openLoanSheet(opener) {
    if (state.busy || !state.selected.length || el.loanSheet.open) return;
    state.opener = opener || null;
    state.loanFailures = {};
    state.loanDueTouched = false;
    // 今借りられない機材だけなら借りる日は明日を初期値にする（予約のため）。それ以外は空欄（即時貸出）
    el.loanStart.value = onlyReservable() ? addDays(jstToday(), 1) : "";
    el.loanDue.value = defaultLoanDue();
    el.loanNote.value = "";
    updateNoteCount();
    setStatus(el.loanError, "");
    refreshLoanSheet();
    el.loanSheet.showModal();
    el.loanTitle.focus();
  }

  // 選択中の機材の一覧。失敗があれば行ごとに理由と対処を出す
  function renderLoanItems() {
    el.loanItems.textContent = "";
    var reserve = isReserveMode();
    state.selected.forEach(function (s) {
      var li = make("li", "sheet-item");

      var row = make("div", "sheet-item-row");
      var text = make("div", "");
      text.appendChild(make("p", "row-name", s.name));
      var meta = s.id;
      if (s.status && s.status !== "available") meta += "・" + (STATUS_LABEL[s.status] || "");
      text.appendChild(make("p", "row-meta", meta));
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
        li.appendChild(make("p", "sheet-item-fail", (reserve ? "予約できません。" : "借りられません。") + failure.message));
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
          suggest.dataset.role = "suggest-due";
          suggest.dataset.due = failure.latest_due_date;
          actions.appendChild(suggest);
        }
        if (failure.available_from) {
          var start = make("button", "btn btn-ghost",
            "借りる日を" + formatDueLabel(failure.available_from) + "にする");
          start.type = "button";
          start.dataset.role = "suggest-start";
          start.dataset.start = failure.available_from;
          actions.appendChild(start);
        }
        li.appendChild(actions);
      }
      el.loanItems.appendChild(li);
    });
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
      refreshLoanSheet();
      if (wasFocused) el.loanSubmit.focus();
    } else if (b.dataset.role === "suggest-due") {
      state.loanDueTouched = true;
      el.loanDue.value = b.dataset.due;
      refreshLoanSheet();
    } else if (b.dataset.role === "suggest-start") {
      el.loanStart.value = b.dataset.start;
      onLoanStartChanged();
    }
  }

  function submitLoan(e) {
    e.preventDefault();
    if (state.busy || !state.selected.length) return;

    var start = el.loanStart.value;
    var problem = loanStartProblem(start);
    if (problem) {
      setStatus(el.loanError, problem);
      el.loanStart.focus();
      return;
    }
    var due = el.loanDue.value;
    problem = loanDueProblem(due);
    if (problem) {
      setStatus(el.loanError, problem);
      el.loanDue.focus();
      return;
    }

    var reserve = isReserveMode();
    var ids = state.selected.map(function (s) { return s.id; });
    var note = el.loanNote.value.trim();
    state.busy = true;
    state.loanFailures = {};
    el.loanSubmit.disabled = true;
    setStatus(el.loanError, "");

    var request = withFeedback(el.loanSubmit, function () {
      return reserve
        ? api("/api/reservations", {
            method: "POST",
            body: { equipment_ids: ids, start_date: start, end_date: due, note: note || null }
          })
        : api("/api/loans", {
            method: "POST",
            body: { equipment_ids: ids, due_date: due, note: note || null }
          });
    });

    request.then(function () {
      state.selected = [];
      el.loanSheet.close();  // フォーカスは onSheetClosed で戻す
      updateBar();
      syncSelectionUI();
      showToast(reserve
        ? ids.length + "点予約しました（" + periodLabel(start, due) + "）"
        : ids.length + "点借りました（返却 " + formatDueLabel(due) + "）", "ok");
      return loadAll().then(focusIfLost);
    }, function (err) {
      if (isAuthError(err)) {
        el.loanSheet.close();
        return showGuest(SESSION_EXPIRED);
      }
      // 409: 何も貸出・予約されていない。シートは閉じず、失敗した機材の行に理由を出す
      if (err.status === 409 && err.data && Array.isArray(err.data.failures)) {
        err.data.failures.forEach(function (f) {
          state.loanFailures[f.equipment_id] = f;
        });
        reportSheetError(
          el.loanSheet,
          el.loanError,
          reserve
            ? "予約できない機材があるため、予約できませんでした。"
            : "借りられない機材があるため、借りられませんでした。"
        );
        refreshLoanSheet();
        return;
      }
      reportSheetError(el.loanSheet, el.loanError, err.userMessage);
    }).then(function () {
      state.busy = false;
      refreshLoanSheet();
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

    withFeedback(el.dueSubmit, function () {
      return api("/api/loans/" + encodeURIComponent(loanId), {
        method: "PATCH",
        body: { due_date: due }
      });
    }).then(function () {
      el.dueSheet.close();
      showToast("「" + name + "」の返却日を" + formatDueLabel(due) + "にしました。", "ok");
      return loadAll().then(focusIfLost);
    }, function (err) {
      if (isAuthError(err)) {
        el.dueSheet.close();
        return showGuest(SESSION_EXPIRED);
      }
      reportSheetError(el.dueSheet, el.dueError, err.userMessage);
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

  // 借りる・返却・選択・返却日・予約の受け取りと取り消しは、ボタンの data-action で振り分ける
  // カード内でタップしても選択を切り替えないクリック対象（操作のボタン・リンク・入力など）
  var CARD_INTERACTIVE = "button, a, input, select, textarea, summary";

  // 選べるカード（.is-selectable）の余白をタップしたら、その機材の選択を付け外しする。
  // 内側のボタン等をタップした場合は何もしない（それぞれの操作に任せる）
  function onCardTap(e) {
    var card = e.target.closest ? e.target.closest(".card.is-selectable") : null;
    if (!card) return;
    if (e.target.closest(CARD_INTERACTIVE)) return;
    if (state.busy) return;
    togglePick(card.dataset.equipmentId, card.dataset.name, card.dataset.status);
  }

  function onAppClick(e) {
    var btn = e.target.closest ? e.target.closest("button[data-action]") : null;
    if (!btn) {
      onCardTap(e);
      return;
    }
    if (btn.disabled) return;
    // 送信中は「借りる」と選択の切り替えを受け付けない（応答が別の選択に混ざるのを防ぐ）
    if (state.busy && (btn.dataset.action === "borrow" || btn.dataset.action === "pick")) return;

    if (btn.dataset.action === "pick") {
      togglePick(btn.dataset.equipmentId, btn.dataset.name, btn.dataset.status);
    } else if (btn.dataset.action === "borrow") {
      // 「借りる」は、その 1 点だけを選んだ状態で詳細シートを開く
      var item = itemById(btn.dataset.equipmentId);
      state.selected = [{
        id: btn.dataset.equipmentId,
        name: btn.dataset.name,
        status: btn.dataset.status,
        next_reservation: item ? item.next_reservation || null : null
      }];
      state.loanFailures = {};
      syncSelectionUI();
      updateBar();
      openLoanSheet(btn);
    } else if (btn.dataset.action === "return") {
      runAction("/api/loans/" + encodeURIComponent(btn.dataset.loanId) + "/return", undefined,
        "「" + btn.dataset.name + "」を返却しました。", btn);
    } else if (btn.dataset.action === "due") {
      openDueSheet(btn);
    } else if (btn.dataset.action === "pickup") {
      runAction("/api/reservations/" + encodeURIComponent(btn.dataset.reservationId) + "/pickup", undefined,
        "「" + btn.dataset.name + "」を借りました（返却 " + formatDueLabel(btn.dataset.due) + "）。", btn);
    } else if (btn.dataset.action === "delete-temp") {
      deleteTemp(btn);
    } else if (btn.dataset.action === "cancel-res") {
      if (!window.confirm(btn.dataset.name + " の予約（" + btn.dataset.period + "）を取り消しますか？")) return;
      runAction("/api/reservations/" + encodeURIComponent(btn.dataset.reservationId) + "/cancel", undefined,
        "「" + btn.dataset.name + "」の予約を取り消しました。");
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
    $("dev-login-admin").addEventListener("click", function () { devLogin("admin"); });
    $("dev-login-member").addEventListener("click", function () { devLogin("member"); });
    el.listHeading = $("list-heading");
    el.listStatus = $("list-status");
    el.list = $("equipment-list");
    el.mineStatus = $("mine-status");
    el.mineList = $("mine-list");
    el.resStatus = $("res-status");
    el.resList = $("res-list");
    el.toast = $("toast");
    el.maint = $("maintenance");
    el.maintReload = $("maint-reload");
    el.maintReload.addEventListener("click", function () { location.reload(); });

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
    el.loanStart = $("loan-start");
    el.loanStartHint = $("loan-start-hint");
    el.loanNotice = $("loan-notice");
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

    el.tempOpen = $("temp-open-btn");
    el.tempSheet = $("temp-sheet");
    el.tempForm = $("temp-form");
    el.tempName = $("temp-name");
    el.tempNote = $("temp-note");
    el.tempError = $("temp-error");
    el.tempClose = $("temp-close-btn");
    el.tempSubmit = $("temp-submit-btn");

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

    // 送信中は Esc でも閉じさせない（Chromium は cancel 連打で閉じることがあるため keydown でも抑止する）
    function guardSheetDuringBusy(sheet) {
      sheet.addEventListener("cancel", function (e) {
        if (state.busy) e.preventDefault();
      });
      sheet.addEventListener("keydown", function (e) {
        if (state.busy && e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
        }
      });
    }

    el.loanSheet.addEventListener("close", onSheetClosed);
    guardSheetDuringBusy(el.loanSheet);
    el.loanClose.addEventListener("click", function () {
      if (!state.busy) el.loanSheet.close();
    });
    el.loanForm.addEventListener("submit", submitLoan);
    el.loanStart.addEventListener("input", onLoanStartChanged);
    el.loanDue.addEventListener("input", function () {
      state.loanDueTouched = true;
      setStatus(el.loanError, "");
      refreshLoanSheet();
    });
    el.loanQuick.addEventListener("click", function (e) {
      var b = e.target.closest ? e.target.closest("button[data-days]") : null;
      if (!b) return;
      state.loanDueTouched = true;
      setStatus(el.loanError, "");
      el.loanDue.value = addDays(loanFrom(), Number(b.dataset.days));
      refreshLoanSheet();
    });
    el.loanNote.addEventListener("input", updateNoteCount);
    el.loanItems.addEventListener("click", onLoanItemsClick);

    el.dueSheet.addEventListener("close", onSheetClosed);
    guardSheetDuringBusy(el.dueSheet);
    el.dueClose.addEventListener("click", function () {
      if (!state.busy) el.dueSheet.close();
    });
    el.dueForm.addEventListener("submit", submitDue);

    el.tempOpen.addEventListener("click", function () { openTempSheet(el.tempOpen); });
    el.tempSheet.addEventListener("close", onSheetClosed);
    guardSheetDuringBusy(el.tempSheet);
    el.tempClose.addEventListener("click", function () {
      if (!state.busy) el.tempSheet.close();
    });
    el.tempForm.addEventListener("submit", submitTemp);
    el.dueSuggest.addEventListener("click", function () {
      dueSheetField.set(el.dueSuggest.dataset.due);
    });

    api("/api/me").then(function (me) {
      showApp(me);
    }, function (e) {
      if (isAuthError(e)) return showGuest("");
      // 一時停止・削除されたアカウント（403）は、理由を出してログイン画面にする
      if (e && e.status === 403) return showGuest(accountErrorMessage(e));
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
