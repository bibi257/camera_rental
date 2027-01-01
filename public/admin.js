// 機材貸出 管理画面（素の JavaScript・外部ライブラリなし）
// API から来た文字列は必ず textContent / value で扱う（innerHTML は使わない）。
// 権限の判定と入力の検証はサーバー側で行う。ここの検証は利用者への補助。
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
  var CONDITION_OPTIONS = [
    { value: "available", label: "良好" },
    { value: "repair", label: "修理中" },
    { value: "retired", label: "廃棄" }
  ];
  var ID_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;
  // 種類を削除したときに機材を移す先。サーバーと同じ名前にする（削除ボタンは出さない）
  var FALLBACK_CATEGORY = "その他";
  var SESSION_EXPIRED = "セッションが切れました。Discord でログインし直してください。";
  var NETWORK_ERROR = "通信に失敗しました。接続を確認して、もう一度お試しください。";
  var SERVER_ERROR = "サーバーでエラーが発生しました。時間をおいて、もう一度お試しください。";
  // 画像は送信前に縮小する（長辺 1024px 以下・JPEG 品質 0.85）。サーバーの上限は 1MB。
  var IMAGE_MAX_EDGE = 1024;
  var IMAGE_QUALITY = 0.85;
  var IMAGE_MAX_BYTES = 1024 * 1024;
  var IMAGE_READ_ERROR = "画像を読み込めませんでした。JPEG・PNG・WebP の画像を選んでください。";
  var IMAGE_TOO_LARGE = "画像が大きすぎます。別の画像を選んでください。";

  var el = {};
  var state = {
    me: null,   // /api/me の結果（自分の行の判定に使う）
    busy: false,
    // 画像の URL に付ける版番号。差し替え後に古いサムネイルを出さないため、画像を変えるたびに更新する。
    imageVersion: String(Date.now()),
    // 編集欄を開いている機材の ID。一覧を描き直しても開いたままにする
    openEditors: {},
    // 編集欄を開いている部員の ID（同上）
    openMembers: {},
    // 追加フォームで選んだ写真（縮小済みの Blob になる Promise）。選んでいなければ null
    addPhoto: null,
    // 追加フォームの写真プレビュー用の URL（差し替え・リセット時に破棄する）
    addPhotoUrl: null,
    // 部員の「借りられない機材」の選択肢に使う
    equipmentItems: null,
    categories: null,
    members: null,
    // 削除の確認シートで選んでいる機材（{ id, name }）と、開いたボタン（閉じたあとフォーカスを戻す）
    deleteTarget: null,
    deleteOpener: null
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

  var WEEK = ["日", "月", "火", "水", "木", "金", "土"];

  // "YYYY-MM-DD" → "M/D(曜)"
  function formatDueLabel(ymd) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd || "");
    if (!m) return ymd || "";
    var d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
    return (d.getUTCMonth() + 1) + "/" + d.getUTCDate() + "(" + WEEK[d.getUTCDay()] + ")";
  }

  function periodLabel(start, end) {
    return start === end ? formatDueLabel(start) : formatDueLabel(start) + " 〜 " + formatDueLabel(end);
  }

  function makeError(status, message) {
    var err = new Error(message);
    err.status = status;
    err.userMessage = message;
    return err;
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

  // fetch の薄いラッパー。失敗時は status（通信失敗は null）と userMessage（API の error 文面）を持つ Error を投げる
  // body は JSON、rawBody（contentType と組で指定）は画像などのバイナリをそのまま送る
  function api(path, options) {
    var opts = options || {};
    var init = { method: opts.method || "GET", credentials: "same-origin", headers: {} };
    if (opts.body !== undefined) {
      init.headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(opts.body);
    } else if (opts.rawBody !== undefined) {
      init.headers["Content-Type"] = opts.contentType;
      init.body = opts.rawBody;
    }
    return fetch(path, init).then(function (res) {
      if (res.status >= 500) showMaintenance();
      return res.json().catch(function () { return null; }).then(function (data) {
        if (res.ok) {
          if (data === null) throw makeError(res.status, SERVER_ERROR);
          return data;
        }
        var message = data && typeof data.error === "string" ? data.error : SERVER_ERROR;
        throw makeError(res.status, message);
      });
    }, function () {
      throw makeError(null, NETWORK_ERROR);
    });
  }

  function setStatus(node, text) {
    node.textContent = text || "";
    node.hidden = !text;
  }

  function clearList(list) {
    list.textContent = "";
    list.hidden = true;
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

  // 表示する画面を 1 つだけ残す
  function showView(view) {
    el.boot.hidden = true;
    el.guest.hidden = view !== "guest";
    el.denied.hidden = view !== "denied";
    el.admin.hidden = view !== "admin";
  }

  function showGuest(message) {
    showView("guest");
    el.guestMessage.textContent = message || "";
    el.guestMessage.hidden = !message;
  }

  function showDenied(message) {
    showView("denied");
    el.deniedMessage.textContent = message;
  }

  function setBusy(on) {
    el.admin.setAttribute("aria-busy", on ? "true" : "false");
    Array.prototype.forEach.call(el.admin.querySelectorAll("button"), function (b) {
      b.disabled = on;
    });
  }

  // 読み込み失敗の処理。セッション切れならログイン案内へ、それ以外は節の中に文面を出す
  function failSection(e, list, statusNode) {
    if (e.status === 401) return showGuest(SESSION_EXPIRED);
    clearList(list);
    setStatus(statusNode, e.userMessage);
  }

  // 操作（追加・保存・返却・切替）を 1 件ずつ行う。成功時は結果をトーストで出し、該当節を再読み込みする
  function runAction(opts) {
    if (state.busy) return;
    state.busy = true;
    setBusy(true);

    api(opts.path, {
      method: opts.method,
      body: opts.body,
      rawBody: opts.rawBody,
      contentType: opts.contentType
    }).then(function (data) {
      // success は文字列、または応答を受けて文字列を返す関数（割り当てられた ID を出すときに使う）
      showToast(typeof opts.success === "function" ? opts.success(data) : opts.success, "ok");
      if (opts.onSuccess) opts.onSuccess();
      return opts.reload();
    }, function (e) {
      if (e.status === 401) return showGuest(SESSION_EXPIRED);
      showToast(e.userMessage, "error");
    }).then(function () {
      state.busy = false;
      setBusy(false);
      if (opts.always) opts.always();
    });
  }

  // ---------- 貸出中の一覧 ----------

  function loadLoans() {
    setStatus(el.loansStatus, "読み込み中…");
    return api("/api/admin/loans").then(renderLoans, function (e) {
      failSection(e, el.loansList, el.loansStatus);
    });
  }

  function loanDueLine(loan) {
    var p = make("p", "row-due");
    if (loan.due_date === null || loan.due_date === undefined) {
      p.textContent = "返却日未設定";
      return p;
    }
    var days = loan.days_left;
    var label = formatDueLabel(loan.due_date);
    if (loan.overdue) {
      var mark = make("span", "badge-mark mark-overdue");
      mark.setAttribute("aria-hidden", "true");
      p.appendChild(mark);
      p.appendChild(document.createTextNode(
        "返却予定: " + label + "（返却超過 " + Math.abs(days) + "日）"
      ));
      return p;
    }
    var suffix = days === 0 ? "（今日まで）" : days === 1 ? "（明日まで）" : typeof days === "number" ? "（あと" + days + "日）" : "";
    p.textContent = "返却予定: " + label + suffix;
    return p;
  }

  function renderLoans(loans) {
    clearList(el.loansList);
    if (!loans.length) {
      setStatus(el.loansStatus, "貸出中の機材はありません。");
      return;
    }
    setStatus(el.loansStatus, "");
    loans.forEach(function (loan) {
      var li = make("li", "row");
      var text = make("div", "row-text");
      text.appendChild(make("p", "row-name", loan.equipment_name));
      text.appendChild(make("p", "row-meta", "借りている人: " + loan.member_name));
      text.appendChild(make("p", "row-meta", "借りた日時: " + formatJst(loan.borrowed_at)));
      text.appendChild(loanDueLine(loan));
      if (loan.note) text.appendChild(make("p", "row-meta", "備考: " + loan.note));
      li.appendChild(text);

      var b = make("button", "btn btn-primary", "代理返却");
      b.type = "button";
      b.dataset.action = "return-loan";
      b.dataset.loanId = String(loan.loan_id);
      b.dataset.name = loan.equipment_name;
      b.setAttribute("aria-label", loan.equipment_name + "を代理返却する");
      li.appendChild(b);

      el.loansList.appendChild(li);
    });
    el.loansList.hidden = false;
  }

  function onLoansClick(e) {
    var btn = e.target.closest ? e.target.closest("button[data-action]") : null;
    if (!btn || btn.disabled || btn.dataset.action !== "return-loan") return;
    runAction({
      method: "POST",
      path: "/api/admin/loans/" + encodeURIComponent(btn.dataset.loanId) + "/return",
      success: "「" + btn.dataset.name + "」を代理返却しました。",
      reload: function () {
        // 返却で機材の状態と部員の貸出中件数も変わるので、機材管理と部員一覧も読み直す
        return Promise.all([loadLoans(), loadEquipment(), loadMembers()]);
      }
    });
  }

  // ---------- 有効な予約の一覧 ----------

  function loadReservations() {
    setStatus(el.reservationsStatus, "読み込み中…");
    return api("/api/admin/reservations").then(renderReservations, function (e) {
      failSection(e, el.reservationsList, el.reservationsStatus);
    });
  }

  function renderReservations(reservations) {
    clearList(el.reservationsList);
    if (!reservations.length) {
      setStatus(el.reservationsStatus, "有効な予約はありません。");
      return;
    }
    setStatus(el.reservationsStatus, "");
    reservations.forEach(function (r) {
      var li = make("li", "row");
      var text = make("div", "row-text");
      text.appendChild(make("p", "row-name", r.equipment_name + "（" + r.equipment_id + "）"));
      var who = "予約者: " + r.member_name + (r.member_active ? "" : "（一時停止中）");
      text.appendChild(make("p", "row-meta", who));
      var period = periodLabel(r.start_date, r.end_date);
      text.appendChild(make("p", "row-meta", "期間: " + period));
      if (r.note) text.appendChild(make("p", "row-meta", "備考: " + r.note));
      li.appendChild(text);

      var b = make("button", "btn btn-ghost", "予約を取り消す");
      b.type = "button";
      b.dataset.action = "cancel-reservation";
      b.dataset.reservationId = String(r.reservation_id);
      b.dataset.name = r.equipment_name;
      b.dataset.member = r.member_name;
      b.dataset.period = period;
      b.setAttribute("aria-label", r.member_name + "さんの" + r.equipment_name + "の予約を取り消す");
      li.appendChild(b);

      el.reservationsList.appendChild(li);
    });
    el.reservationsList.hidden = false;
  }

  function onReservationsClick(e) {
    var btn = e.target.closest ? e.target.closest("button[data-action]") : null;
    if (!btn || btn.disabled || btn.dataset.action !== "cancel-reservation") return;
    if (!window.confirm(btn.dataset.member + "さんの「" + btn.dataset.name + "」の予約（" + btn.dataset.period + "）を取り消します。よろしいですか？")) {
      return;
    }
    runAction({
      method: "POST",
      path: "/api/reservations/" + encodeURIComponent(btn.dataset.reservationId) + "/cancel",
      success: "「" + btn.dataset.name + "」の予約を取り消しました。",
      reload: function () {
        // 予約取り消しで機材の状態も変わるので、機材管理の一覧も読み直す
        return Promise.all([loadReservations(), loadEquipment()]);
      }
    });
  }

  // ---------- 機材管理 ----------

  // 入力欄の値を name で取り出す（前後の空白は除く）
  function readField(form, name) {
    var field = form.querySelector('[name="' + name + '"]');
    return field ? field.value.trim() : "";
  }

  var EQUIPMENT_EDIT_FIELDS = ["name", "category", "note", "reference_url", "condition"];

  // 描き直し前に、保存済み値から変更されている入力欄だけを機材 ID ごとに退避する（clearId は保存成功した自身なので除外）
  function captureEquipmentDrafts(clearId) {
    var drafts = {};
    var prevById = {};
    (state.equipmentItems || []).forEach(function (item) { prevById[item.id] = item; });
    Array.prototype.forEach.call(el.equipmentList.querySelectorAll("form.admin-edit"), function (form) {
      var id = form.dataset.equipmentId;
      if (!id || id === clearId) return;
      var prev = prevById[id];
      var changed = {};
      var hasChange = false;
      EQUIPMENT_EDIT_FIELDS.forEach(function (fieldName) {
        var input = form.querySelector('[name="' + fieldName + '"]');
        if (!input) return;
        var saved = prev ? (prev[fieldName] || "") : "";
        if (input.value !== saved) {
          changed[fieldName] = input.value;
          hasChange = true;
        }
      });
      if (hasChange) drafts[id] = changed;
    });
    return drafts;
  }

  function restoreEquipmentDrafts(drafts) {
    if (!drafts) return;
    Array.prototype.forEach.call(el.equipmentList.querySelectorAll("form.admin-edit"), function (form) {
      var draft = drafts[form.dataset.equipmentId];
      if (!draft) return;
      EQUIPMENT_EDIT_FIELDS.forEach(function (fieldName) {
        if (!(fieldName in draft)) return;
        var input = form.querySelector('[name="' + fieldName + '"]');
        if (input) input.value = draft[fieldName];
      });
    });
  }

  function loadEquipment(opts) {
    var clearId = opts && opts.clearDraftId;
    setStatus(el.equipmentStatus, "読み込み中…");
    return api("/api/equipment").then(function (items) {
      renderEquipment(items, clearId);
    }, function (e) {
      failSection(e, el.equipmentList, el.equipmentStatus);
    });
  }

  function renderEquipment(items, clearDraftId) {
    var drafts = captureEquipmentDrafts(clearDraftId);
    state.equipmentItems = items;
    refreshBanSelects(); // 禁止の選択肢を最新の機材にする（部員カードは作り直さない）
    clearList(el.equipmentList);
    if (!items.length) {
      setStatus(el.equipmentStatus, "機材はまだ登録されていません。上のフォームから追加できます。");
      return;
    }
    setStatus(el.equipmentStatus, "");
    items.forEach(function (item) {
      el.equipmentList.appendChild(buildEquipmentCard(item));
    });
    restoreEquipmentDrafts(drafts);
    el.equipmentList.hidden = false;
  }

  function labelled(caption, input) {
    var label = make("label", "field");
    label.appendChild(make("span", "", caption));
    label.appendChild(input);
    return label;
  }

  function textInput(name, value, maxLength) {
    var input = make("input");
    input.type = "text";
    input.name = name;
    input.value = value;
    input.autocomplete = "off";
    if (maxLength) input.maxLength = maxLength;
    return input;
  }

  function conditionSelect(current) {
    var select = make("select");
    select.name = "condition";
    CONDITION_OPTIONS.forEach(function (opt) {
      var option = make("option", "", opt.label);
      option.value = opt.value;
      option.selected = opt.value === current;
      select.appendChild(option);
    });
    return select;
  }

  // 画像の URL。版番号を付けて、差し替え後に古い画像を出さない
  function imageUrl(id) {
    return "/api/equipment/" + encodeURIComponent(id) + "/image?v=" + state.imageVersion;
  }

  // 現在の画像（サムネイル）。読み込みに失敗したら壊れた表示を残さず、文字だけにする
  function thumbnail(item) {
    var img = make("img", "thumb");
    img.alt = item.name + "の写真";
    img.loading = "lazy";
    img.addEventListener("error", function () {
      img.replaceWith(make("p", "status-text", "画像を表示できませんでした。"));
    });
    img.src = imageUrl(item.id);
    return img;
  }

  // 画像の操作（現在の画像・ファイル選択・削除）。ファイルを選ぶと onImageChange が縮小して送る
  function buildImageBlock(item) {
    var box = make("div", "image-admin");
    if (item.has_image) {
      box.appendChild(thumbnail(item));
    } else {
      box.appendChild(make("p", "status-text", "画像はまだ登録されていません。"));
    }

    // ファイル選択は標準の表示（英語の「Choose File」など）を隠し、ほかのボタンと同じ見た目のラベルにする
    var row = make("div", "image-actions");
    var pick = make("label", "file-pick");
    var file = make("input", "visually-hidden");
    file.type = "file";
    file.accept = "image/*";
    file.dataset.action = "upload-image";
    file.dataset.equipmentId = item.id;
    file.dataset.name = item.name;
    file.setAttribute("aria-label", item.name + (item.has_image ? "の写真を差し替える" : "の写真を選ぶ"));
    pick.appendChild(file);
    pick.appendChild(make("span", "btn btn-ghost", item.has_image ? "写真を差し替える" : "写真を選ぶ"));
    row.appendChild(pick);
    box.appendChild(row);

    if (item.has_image) {
      var del = make("button", "btn btn-ghost", "画像を削除");
      del.type = "button";
      del.dataset.action = "delete-image";
      del.dataset.equipmentId = item.id;
      del.dataset.name = item.name;
      del.setAttribute("aria-label", item.name + "の画像を削除する");
      row.appendChild(del);
    }
    return box;
  }

  function buildEquipmentCard(item) {
    var condition = item.condition;

    var li = make("li", "card card-" + item.status);

    var head = make("div", "card-head");
    var cardName = make("h3", "card-name", item.name);
    // 部員が作った一時的な機材には「一時」の印（それ以外は従来どおり）
    if (item.temporary) cardName.appendChild(make("span", "badge badge-temp", "一時"));
    head.appendChild(cardName);
    head.appendChild(make("span", "badge badge-" + item.status, STATUS_LABEL[item.status] || item.status));
    li.appendChild(head);

    var facts = make("dl", "facts");
    facts.appendChild(make("dt", "", "ID"));
    facts.appendChild(make("dd", "", item.id));
    facts.appendChild(make("dt", "", "種類"));
    facts.appendChild(make("dd", "", item.category));
    li.appendChild(facts);

    // 編集欄（画像・名前・種類・備考・状態）は「編集する」で開く。スマホで一覧が長くなりすぎないように
    var details = make("details", "admin-details");
    details.open = !!state.openEditors[item.id];
    details.addEventListener("toggle", function () {
      if (details.open) state.openEditors[item.id] = true;
      else delete state.openEditors[item.id];
    });
    var summary = make("summary", "btn btn-ghost");
    summary.appendChild(make("span", "when-closed", "編集する"));
    summary.appendChild(make("span", "when-open", "編集を閉じる"));
    summary.appendChild(make("span", "visually-hidden", "（" + item.name + "）"));
    details.appendChild(summary);

    details.appendChild(buildImageBlock(item));

    var form = make("form", "admin-edit");
    form.noValidate = true;
    form.dataset.equipmentId = item.id;
    // 字数の上限はサーバー（src/lib/equipment-create.ts）と同じ
    form.appendChild(labelled("名前", textInput("name", item.name, 100)));
    form.appendChild(labelled("種類", textInput("category", item.category, 50)));
    form.appendChild(labelled("備考", textInput("note", item.note || "", 500)));
    var refInput = textInput("reference_url", item.reference_url || "");
    refInput.type = "url";
    form.appendChild(labelled("参照URL（任意）", refInput));
    form.appendChild(labelled("状態", conditionSelect(condition)));

    var save = make("button", "btn btn-primary", "保存する");
    save.type = "submit";
    save.dataset.action = "save-equipment";
    save.setAttribute("aria-label", item.name + "の変更を保存する");
    form.appendChild(save);

    // 削除は確認シートを経由する（通常・一時的のどちらも）。フォームの下部に置く
    var removeEquipment = make("button", "btn btn-danger", "この機材を削除");
    removeEquipment.type = "button";
    removeEquipment.dataset.action = "open-delete-equipment";
    removeEquipment.dataset.equipmentId = item.id;
    removeEquipment.dataset.name = item.name;
    removeEquipment.setAttribute("aria-label", item.name + "を削除する");
    form.appendChild(removeEquipment);

    details.appendChild(form);
    li.appendChild(details);

    // 一時的な機材は一覧側からも削除できる（同じ確認シートを使う）
    if (item.temporary) {
      var del = make("button", "btn btn-ghost", "削除");
      del.type = "button";
      del.dataset.action = "open-delete-equipment";
      del.dataset.equipmentId = item.id;
      del.dataset.name = item.name;
      del.setAttribute("aria-label", item.name + "を削除");
      li.appendChild(del);
    }
    return li;
  }

  // ---------- 種類（追加フォーム） ----------

  var NEW_CATEGORY = "__new__";

  // 種類の select（一覧にあるとき）。テキスト入力だけに切り替わっていたら null
  function categorySelect() {
    return el.addForm.querySelector('select[name="category"]');
  }

  // 「新規追加…」を選んだときだけ、新しい種類名の入力欄を出す
  function toggleNewCategory(focus) {
    var select = categorySelect();
    var isNew = !!select && select.value === NEW_CATEGORY;
    el.categoryNewField.hidden = !isNew;
    if (isNew && focus) el.categoryNew.focus();
  }

  function option(value, label) {
    var o = make("option", "", label);
    o.value = value;
    return o;
  }

  // 種類の一覧（GET /api/categories の結果）で選択肢を作り直す
  function renderCategories(names) {
    state.categories = names;
    refreshBanSelects(); // 禁止の選択肢を最新の種類にする（部員カードは作り直さない）
    renderCategoryList(names);
    var select = categorySelect();
    if (!select) return; // 取得失敗でテキスト入力に切り替え済み
    select.textContent = "";
    select.appendChild(option("", "選んでください"));
    names.forEach(function (name) {
      select.appendChild(option(name, name));
    });
    select.appendChild(option(NEW_CATEGORY, "新規追加…"));
    select.value = "";
    toggleNewCategory(false);
  }

  // 種類の一覧が取れないときは、select をテキスト入力に差し替えて追加を止めない
  function fallbackCategoryText() {
    var select = categorySelect();
    if (!select) return;
    var input = make("input");
    input.type = "text";
    input.name = "category";
    input.autocomplete = "off";
    select.replaceWith(input);
    el.categoryNewField.hidden = true;
  }

  function loadCategories() {
    setStatus(el.categoriesStatus, "読み込み中…");
    return api("/api/categories").then(renderCategories, function (e) {
      failSection(e, el.categoriesList, el.categoriesStatus);
      if (e.status === 401) return;
      fallbackCategoryText();
    });
  }

  // ---------- 種類の管理（並び替え・削除） ----------

  // 種類の一覧（並び順どおり）。↑↓ と削除を出す。「その他」には削除ボタンを出さない
  function renderCategoryList(names) {
    clearList(el.categoriesList);
    if (!names.length) {
      setStatus(el.categoriesStatus, "種類はまだありません。");
      return;
    }
    setStatus(el.categoriesStatus, "");
    names.forEach(function (name, index) {
      var li = make("li", "row category-row");
      li.appendChild(make("span", "row-name", name));

      var actions = make("div", "category-actions");
      actions.appendChild(categoryButton("↑", "category-up", name, index, index === 0,
        "「" + name + "」を上へ移す"));
      actions.appendChild(categoryButton("↓", "category-down", name, index, index === names.length - 1,
        "「" + name + "」を下へ移す"));
      if (name !== FALLBACK_CATEGORY) {
        actions.appendChild(categoryButton("削除", "category-delete", name, index, false,
          "「" + name + "」を削除する"));
      }
      li.appendChild(actions);
      el.categoriesList.appendChild(li);
    });
    el.categoriesList.hidden = false;
  }

  function categoryButton(label, action, name, index, disabled, ariaLabel) {
    var b = make("button", "btn btn-ghost", label);
    b.type = "button";
    b.dataset.action = action;
    b.dataset.name = name;
    b.dataset.index = String(index);
    b.disabled = disabled;
    b.setAttribute("aria-label", ariaLabel);
    return b;
  }

  // 並び順の保存（names は新しい並びの全種類）
  function saveCategoryOrder(names) {
    runAction({
      method: "PUT",
      path: "/api/admin/categories/order",
      body: { names: names },
      success: "種類の並び順を保存しました。",
      reload: loadCategories
    });
  }

  function onCategoriesClick(e) {
    var btn = e.target.closest ? e.target.closest("button[data-action]") : null;
    if (!btn || btn.disabled || state.busy) return;
    var name = btn.dataset.name;
    var index = Number(btn.dataset.index);
    var names = (state.categories || []).slice();

    if (btn.dataset.action === "category-up" || btn.dataset.action === "category-down") {
      var target = btn.dataset.action === "category-up" ? index - 1 : index + 1;
      if (target < 0 || target >= names.length) return;
      names[index] = names[target];
      names[target] = name;
      return saveCategoryOrder(names);
    }

    if (btn.dataset.action === "category-delete") {
      if (!window.confirm("「" + name + "」を削除します。その種類の機材は「" + FALLBACK_CATEGORY + "」に移ります。よろしいですか？")) {
        return;
      }
      runAction({
        method: "DELETE",
        path: "/api/admin/categories/" + encodeURIComponent(name),
        success: function (data) {
          return "「" + name + "」を削除しました。機材 " + data.moved_equipment + " 点を「" + FALLBACK_CATEGORY + "」に移しました。";
        },
        // 機材の種類と種類単位の貸出制限が変わるので、機材一覧と部員一覧も読み直す
        reload: function () {
          return Promise.all([loadCategories(), loadEquipment(), loadMembers()]);
        }
      });
    }
  }

  function onCategoryChange(e) {
    if (e.target.name !== "category" || e.target.tagName !== "SELECT") return;
    toggleNewCategory(true);
  }

  // 種類の値。「新規追加…」を選んでいれば新しい種類名の入力欄の値を使う
  function readCategory(form) {
    var field = form.querySelector('[name="category"]');
    if (!field) return "";
    if (field.tagName === "SELECT" && field.value === NEW_CATEGORY) {
      return el.categoryNew.value.trim();
    }
    return field.value.trim();
  }

  // 写真の選択を捨てる（プレビューも消す）
  function clearAddPhoto() {
    state.addPhoto = null;
    if (state.addPhotoUrl) {
      URL.revokeObjectURL(state.addPhotoUrl);
      state.addPhotoUrl = null;
    }
    el.photoPreview.removeAttribute("src");
    el.photoPreview.hidden = true;
  }

  function resetAddForm() {
    el.addForm.reset();
    clearAddPhoto();
    toggleNewCategory(false);
  }

  // 追加フォームで写真を選んだら、その場で縮小してプレビューを出す。
  // 縮小に失敗したら選び直させる（機材はまだ作らない）
  function onAddPhotoChange(e) {
    var input = e.target;
    if (input.id !== "equipment-photo") return;
    var file = input.files && input.files[0];
    clearAddPhoto();
    if (!file) return;

    var pending = shrinkImage(file);
    state.addPhoto = pending;
    pending.then(function (blob) {
      if (state.addPhoto !== pending) return; // 選び直された後の古い結果は捨てる
      state.addPhotoUrl = URL.createObjectURL(blob);
      el.photoPreview.src = state.addPhotoUrl;
      el.photoPreview.hidden = false;
    }, function (err) {
      if (state.addPhoto !== pending) return;
      clearAddPhoto();
      input.value = "";
      showToast(err.message, "error");
    });
  }

  // 追加フォーム。機材を作ってから、写真があれば作られた機材へ送る。
  // 写真だけの失敗は全体の失敗にせず、機材は作成済みとして警告を出す。
  function onAddSubmit(e) {
    e.preventDefault();
    if (state.busy) return;
    var form = el.addForm;
    var body = {
      id: readField(form, "id"), // 空欄ならサーバーが自動で割り当てる
      name: readField(form, "name"),
      category: readCategory(form),
      note: readField(form, "note"),
      reference_url: readField(form, "reference_url")
    };
    if (body.id && !ID_PATTERN.test(body.id)) {
      return showToast("機材 ID は半角英数字と - _ の 1〜32 文字で入力してください。", "error");
    }
    if (!body.name) return showToast("名前を入力してください。", "error");
    if (!body.category) return showToast("種類を入力してください。", "error");

    state.busy = true;
    setBusy(true);

    var created = null;
    var hasPhoto = !!state.addPhoto;
    // 写真は縮小が終わってから送る（縮小に失敗したら機材は作らない）
    (state.addPhoto || Promise.resolve(null))
      .then(function (blob) {
        return api("/api/admin/equipment", { method: "POST", body: body }).then(function (row) {
          created = row;
          if (!blob) return null;
          return api("/api/admin/equipment/" + encodeURIComponent(row.id) + "/image", {
            method: "PUT",
            rawBody: blob,
            contentType: "image/jpeg"
          }).then(function () {
            return null;
          }, function (err) {
            if (err.status === 401) throw err;
            return err.userMessage; // 写真だけの失敗は警告として返す
          });
        });
      })
      .then(function (photoWarning) {
        var text = "「" + created.name + "」を追加しました（ID: " + created.id + "）。";
        state.imageVersion = String(Date.now());
        resetAddForm();
        if (photoWarning) {
          showToast(text + "写真は保存できませんでした: " + photoWarning + " 一覧の「写真を選ぶ」から登録し直してください。", "error");
        } else {
          showToast(hasPhoto ? text + "写真も保存しました。" : text, "ok");
        }
        // 新しい種類が増えていることがあるので、選択肢も読み直す
        return Promise.all([loadEquipment(), loadCategories()]);
      }, function (err) {
        if (err.status === 401) return showGuest(SESSION_EXPIRED);
        showToast(err.userMessage || err.message, "error");
      })
      .then(function () {
        state.busy = false;
        setBusy(false);
      });
  }

  // 機材の編集・保存（各行のフォーム）
  function onEquipmentSave(e) {
    var form = e.target;
    if (!form.classList || !form.classList.contains("admin-edit")) return;
    e.preventDefault();
    if (state.busy) return;

    var body = {
      name: readField(form, "name"),
      category: readField(form, "category"),
      note: readField(form, "note"),
      reference_url: readField(form, "reference_url"),
      condition: readField(form, "condition")
    };
    if (!body.name) return showToast("名前を入力してください。", "error");
    if (!body.category) return showToast("種類を入力してください。", "error");

    var id = form.dataset.equipmentId;
    runAction({
      method: "PATCH",
      path: "/api/admin/equipment/" + encodeURIComponent(id),
      body: body,
      success: "「" + body.name + "」を保存しました。",
      reload: function () {
        // 新しい種類を作ったこともあるので種類一覧も読み直す。保存した機材自身の未保存値はクリアする
        return Promise.all([loadEquipment({ clearDraftId: id }), loadCategories()]);
      }
    });
  }

  // ---------- 機材画像 ----------

  // 画像を縮小して JPEG の Blob にする。長辺 IMAGE_MAX_EDGE 以下、背景は白（透明部分を黒く残さない）。
  function shrinkImage(file) {
    return new Promise(function (resolve, reject) {
      var url = URL.createObjectURL(file);
      var img = new Image();
      img.onerror = function () {
        URL.revokeObjectURL(url);
        reject(new Error(IMAGE_READ_ERROR));
      };
      img.onload = function () {
        URL.revokeObjectURL(url);
        var w = img.naturalWidth;
        var h = img.naturalHeight;
        if (!w || !h) return reject(new Error(IMAGE_READ_ERROR));

        var scale = Math.min(1, IMAGE_MAX_EDGE / Math.max(w, h));
        var canvas = document.createElement("canvas");
        canvas.width = Math.max(1, Math.round(w * scale));
        canvas.height = Math.max(1, Math.round(h * scale));
        var ctx = canvas.getContext("2d");
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

        canvas.toBlob(function (blob) {
          if (!blob) return reject(new Error(IMAGE_READ_ERROR));
          if (blob.size > IMAGE_MAX_BYTES) return reject(new Error(IMAGE_TOO_LARGE));
          resolve(blob);
        }, "image/jpeg", IMAGE_QUALITY);
      };
      img.src = url;
    });
  }

  // ファイルを選んだら縮小して PUT する。成功すると一覧を読み直してサムネイルを更新する
  function onImageChange(e) {
    var input = e.target;
    if (!input.dataset || input.dataset.action !== "upload-image") return;
    var file = input.files && input.files[0];
    input.value = ""; // 同じファイルを続けて選べるように空に戻す
    if (!file) return;
    if (state.busy) return showToast("処理中です。終わってからもう一度選んでください。", "error");

    var id = input.dataset.equipmentId;
    var name = input.dataset.name;
    shrinkImage(file).then(function (blob) {
      state.imageVersion = String(Date.now());
      runAction({
        method: "PUT",
        path: "/api/admin/equipment/" + encodeURIComponent(id) + "/image",
        rawBody: blob,
        contentType: "image/jpeg",
        success: "「" + name + "」の画像を保存しました。",
        reload: loadEquipment
      });
    }, function (err) {
      showToast(err.message, "error");
    });
  }

  // 画像の削除ボタン（確認してから DELETE する）
  function onEquipmentClick(e) {
    var btn = e.target.closest ? e.target.closest("button[data-action]") : null;
    if (!btn || btn.disabled) return;

    if (btn.dataset.action === "delete-image") {
      if (!window.confirm("「" + btn.dataset.name + "」の画像を削除します。よろしいですか？")) return;
      runAction({
        method: "DELETE",
        path: "/api/admin/equipment/" + encodeURIComponent(btn.dataset.equipmentId) + "/image",
        success: "「" + btn.dataset.name + "」の画像を削除しました。",
        reload: loadEquipment
      });
    } else if (btn.dataset.action === "open-delete-equipment") {
      openDeleteSheet(btn);
    }
  }

  // ---------- 機材の削除（確認シート） ----------

  function openDeleteSheet(btn) {
    if (state.busy) return showToast("処理中です。終わってからもう一度押してください。", "error");
    state.deleteTarget = { id: btn.dataset.equipmentId, name: btn.dataset.name };
    state.deleteOpener = btn;
    el.deleteTarget.textContent = btn.dataset.name + "（ID: " + btn.dataset.equipmentId + "）";
    el.deleteConfirm.disabled = false;
    el.deleteSheet.showModal();
    el.deleteCancel.focus();
  }

  // 確定：シートを閉じて DELETE する。成功なら編集欄も閉じて一覧を読み直す。失敗（409 など）の理由はトーストで出す
  function submitDelete() {
    var target = state.deleteTarget;
    if (!target) return;
    if (state.busy) return showToast("処理中です。終わってからもう一度押してください。", "error");
    el.deleteConfirm.disabled = true;
    runAction({
      method: "DELETE",
      path: "/api/admin/equipment/" + encodeURIComponent(target.id),
      success: "「" + target.name + "」を削除しました。",
      onSuccess: function () {
        delete state.openEditors[target.id];
      },
      always: closeDeleteSheet,
      reload: loadEquipment
    });
  }

  function closeDeleteSheet() {
    if (el.deleteSheet.open) el.deleteSheet.close();
  }

  function onDeleteSheetClosed() {
    var opener = state.deleteOpener;
    state.deleteOpener = null;
    state.deleteTarget = null;
    el.deleteConfirm.disabled = false;
    // 開いたボタンが残っていればフォーカスを戻す（削除されて消えていたら何もしない）
    if (opener && document.body.contains(opener)) opener.focus();
  }

  // ---------- 部員管理 ----------

  var DISCORD_ID_PATTERN = /^\d{17,20}$/;

  // 描き直し前に、保存済み値から変更されている部員カード入力だけを退避する
  function captureMemberDrafts(opts) {
    var clearNameId = opts && opts.clearNameDraftId ? String(opts.clearNameDraftId) : null;
    var clearBanId = opts && opts.clearBanDraftId ? String(opts.clearBanDraftId) : null;
    var drafts = {};
    var prevById = {};
    (state.members || []).forEach(function (m) { prevById[String(m.id)] = m; });
    Array.prototype.forEach.call(el.membersList.querySelectorAll("form.member-edit"), function (form) {
      var id = form.dataset.memberId;
      if (!id || id === clearNameId) return;
      var input = form.querySelector('[name="name"]');
      var prev = prevById[id];
      if (input && input.value !== (prev ? prev.name : "")) {
        drafts[id] = drafts[id] || {};
        drafts[id].name = input.value;
      }
    });
    Array.prototype.forEach.call(el.membersList.querySelectorAll("form.ban-add"), function (form) {
      var id = form.dataset.memberId;
      if (!id || id === clearBanId) return;
      var select = form.querySelector('select[name="ban"]');
      if (select && select.value) {
        drafts[id] = drafts[id] || {};
        drafts[id].ban = select.value;
      }
    });
    return drafts;
  }

  function restoreMemberDrafts(drafts) {
    if (!drafts) return;
    Array.prototype.forEach.call(el.membersList.querySelectorAll("form.member-edit"), function (form) {
      var draft = drafts[form.dataset.memberId];
      if (!draft || !("name" in draft)) return;
      var input = form.querySelector('[name="name"]');
      if (input) input.value = draft.name;
    });
    Array.prototype.forEach.call(el.membersList.querySelectorAll("form.ban-add"), function (form) {
      var draft = drafts[form.dataset.memberId];
      if (!draft || !("ban" in draft)) return;
      var select = form.querySelector('select[name="ban"]');
      if (!select) return;
      select.value = draft.ban;
      if (select.value !== draft.ban) select.value = "";
    });
  }

  function loadMembers(opts) {
    setStatus(el.membersStatus, "読み込み中…");
    return api("/api/admin/members").then(function (members) {
      var drafts = captureMemberDrafts(opts);
      state.members = members;
      renderMembers(drafts);
    }, function (e) {
      state.members = null;
      failSection(e, el.membersList, el.membersStatus);
    });
  }

  function renderMembers(drafts) {
    var members = state.members;
    if (!members) return;
    clearList(el.membersList);
    if (!members.length) {
      setStatus(el.membersStatus, "部員はまだ登録されていません。上のフォームから追加できます。");
      return;
    }
    setStatus(el.membersStatus, "");
    members.forEach(function (m) {
      el.membersList.appendChild(buildMemberCard(m));
    });
    restoreMemberDrafts(drafts);
    el.membersList.hidden = false;
  }

  // 禁止 1 件の表示名
  function banLabel(ban) {
    return ban.type === "category"
      ? "種類「" + ban.category + "」すべて"
      : ban.equipment_id + " " + (ban.equipment_name || "");
  }

  // 禁止を追加する select。すでに禁止しているもの・廃棄の機材は出さない
  function banSelect(m) {
    var bannedCategory = {};
    var bannedEquipment = {};
    m.bans.forEach(function (b) {
      if (b.type === "category") bannedCategory[b.category] = true;
      else bannedEquipment[b.equipment_id] = true;
    });

    var select = make("select");
    select.name = "ban";
    select.appendChild(option("", "選んでください"));

    var categories = (state.categories || []).filter(function (c) { return !bannedCategory[c]; });
    if (categories.length) {
      var byCategory = make("optgroup");
      byCategory.label = "種類ごと（その種類の機材すべて）";
      categories.forEach(function (c) {
        byCategory.appendChild(option("category:" + c, c));
      });
      select.appendChild(byCategory);
    }

    var items = (state.equipmentItems || []).filter(function (item) {
      return item.condition !== "retired" && !bannedEquipment[item.id];
    });
    if (items.length) {
      var byItem = make("optgroup");
      byItem.label = "機材 1 点ずつ";
      items.forEach(function (item) {
        byItem.appendChild(option("equipment:" + item.id, item.id + " " + item.name));
      });
      select.appendChild(byItem);
    }
    return select;
  }

  // 機材・種類を読み直したとき、部員カードの「借りられないようにする」選択肢だけを作り直す。
  // カードごと描き直すと、入力中の名前や選択が消えるため。選んでいた値は、まだ選択肢にあれば残す。
  function refreshBanSelects() {
    if (!state.members) return;
    var byId = {};
    state.members.forEach(function (m) { byId[m.id] = m; });
    Array.prototype.forEach.call(el.membersList.querySelectorAll("form.ban-add"), function (form) {
      var m = byId[Number(form.dataset.memberId)];
      var select = form.querySelector('select[name="ban"]');
      if (!m || !select) return;
      var keep = select.value;
      var fresh = banSelect(m);
      select.textContent = "";
      while (fresh.firstChild) select.appendChild(fresh.firstChild);
      select.value = keep;
      if (select.value !== keep) select.value = "";
    });
  }

  function actionButton(label, className, action, m, ariaLabel) {
    var b = make("button", "btn " + className, label);
    b.type = "button";
    b.dataset.action = action;
    b.dataset.memberId = String(m.id);
    b.dataset.name = m.name;
    if (ariaLabel) b.setAttribute("aria-label", ariaLabel);
    return b;
  }

  // 借りられない機材の一覧と追加欄
  function buildBanBlock(m) {
    var box = make("div", "ban-block");
    box.appendChild(make("h4", "sub-title", "借りられない機材"));

    if (m.bans.length) {
      var list = make("ul", "ban-list");
      m.bans.forEach(function (ban) {
        var li = make("li", "ban-item");
        li.appendChild(make("span", "ban-name", banLabel(ban)));
        var b = actionButton("解除", "btn-ghost", "unban", m, banLabel(ban) + "の貸出制限を解除する");
        b.dataset.banId = String(ban.id);
        b.dataset.label = banLabel(ban);
        li.appendChild(b);
        list.appendChild(li);
      });
      box.appendChild(list);
    } else {
      box.appendChild(make("p", "status-text", "設定していません。"));
    }

    var form = make("form", "ban-add");
    form.noValidate = true;
    form.dataset.memberId = String(m.id);
    form.dataset.name = m.name;
    form.appendChild(labelled("追加する（種類か機材を選ぶ）", banSelect(m)));
    var add = make("button", "btn btn-ghost", "借りられないようにする");
    add.type = "submit";
    add.setAttribute("aria-label", m.name + "が借りられないようにする");
    form.appendChild(add);
    box.appendChild(form);
    return box;
  }

  function buildMemberCard(m) {
    var isMe = !!state.me && m.id === state.me.id;
    var li = make("li", "card member-card" + (m.is_active ? "" : " is-paused"));

    var head = make("div", "card-head");
    head.appendChild(make("h3", "card-name", m.name + (isMe ? "（あなた）" : "")));
    head.appendChild(make("span", "badge " + (m.is_active ? "badge-available" : "badge-repair"),
      m.is_active ? "利用中" : "一時停止"));
    li.appendChild(head);

    var facts = make("dl", "facts");
    facts.appendChild(make("dt", "", "区分"));
    facts.appendChild(make("dd", "", m.is_admin ? "管理者" : "部員"));
    facts.appendChild(make("dt", "", "Discord"));
    facts.appendChild(make("dd", "", m.discord_id || "未連携"));
    if (m.active_loans > 0) {
      facts.appendChild(make("dt", "", "貸出中"));
      facts.appendChild(make("dd", "", m.active_loans + "点"));
    }
    li.appendChild(facts);
    if (m.bans.length) {
      li.appendChild(make("p", "restricted-info",
        "借りられない: " + m.bans.map(banLabel).join("、")));
    }

    var details = make("details", "admin-details");
    details.open = !!state.openMembers[m.id];
    details.addEventListener("toggle", function () {
      if (details.open) state.openMembers[m.id] = true;
      else delete state.openMembers[m.id];
    });
    var summary = make("summary", "btn btn-ghost");
    summary.appendChild(make("span", "when-closed", "編集する"));
    summary.appendChild(make("span", "when-open", "編集を閉じる"));
    summary.appendChild(make("span", "visually-hidden", "（" + m.name + "）"));
    details.appendChild(summary);

    var form = make("form", "admin-edit member-edit");
    form.noValidate = true;
    form.dataset.memberId = String(m.id);
    form.appendChild(labelled("名前", textInput("name", m.name)));
    var save = make("button", "btn btn-primary", "保存する");
    save.type = "submit";
    save.setAttribute("aria-label", m.name + "の変更を保存する");
    form.appendChild(save);
    details.appendChild(form);

    details.appendChild(buildBanBlock(m));

    // 自分自身は一時停止・削除できない（締め出し防止。サーバーでも拒否する）
    var actions = make("div", "member-actions");
    if (isMe) {
      actions.appendChild(make("p", "status-text", "自分自身は一時停止・削除できません。"));
    } else {
      actions.appendChild(m.is_active
        ? actionButton("一時停止する", "btn-ghost", "toggle-member", m, m.name + "を一時停止する")
        : actionButton("再開する", "btn-primary", "toggle-member", m, m.name + "を再開する"));
      actions.lastChild.dataset.active = m.is_active ? "1" : "0";
      actions.appendChild(actionButton("一覧から削除", "btn-ghost", "delete-member", m, m.name + "を一覧から削除する"));
    }
    details.appendChild(actions);

    li.appendChild(details);
    return li;
  }

  function memberPath(id, rest) {
    return "/api/admin/members/" + encodeURIComponent(id) + (rest || "");
  }

  // 部員の追加
  function onMemberAddSubmit(e) {
    e.preventDefault();
    if (state.busy) return;
    var form = el.memberForm;
    var body = { discord_id: readField(form, "discord_id"), name: readField(form, "name") };
    if (!DISCORD_ID_PATTERN.test(body.discord_id)) {
      return showToast("Discord ID は数字 17〜20 桁で入力してください。", "error");
    }
    if (!body.name) return showToast("名前を入力してください。", "error");

    runAction({
      method: "POST",
      path: "/api/admin/members",
      body: body,
      success: function (row) {
        return row.restored
          ? "削除していた「" + row.name + "」を元に戻しました。"
          : "「" + row.name + "」を追加しました。";
      },
      onSuccess: function () {
        form.reset();
      },
      reload: loadMembers
    });
  }

  // 名前の保存・禁止の追加（各カードのフォーム）
  function onMembersSubmit(e) {
    var form = e.target;
    if (!form.classList) return;
    var isEdit = form.classList.contains("member-edit");
    var isBan = form.classList.contains("ban-add");
    if (!isEdit && !isBan) return;
    e.preventDefault();
    if (state.busy) return;
    var id = form.dataset.memberId;

    if (isEdit) {
      var name = readField(form, "name");
      if (!name) return showToast("名前を入力してください。", "error");
      return runAction({
        method: "PATCH",
        path: memberPath(id),
        body: { name: name },
        success: "「" + name + "」を保存しました。",
        reload: function () {
          return loadMembers({ clearNameDraftId: id });
        }
      });
    }

    var value = readField(form, "ban");
    var sep = value.indexOf(":");
    if (sep < 0) return showToast("借りられないようにする種類か機材を選んでください。", "error");
    var kind = value.slice(0, sep);
    var target = value.slice(sep + 1);
    var body = kind === "category" ? { category: target } : { equipment_id: target };
    var what = kind === "category" ? "種類「" + target + "」" : target;
    runAction({
      method: "POST",
      path: memberPath(id, "/bans"),
      body: body,
      success: "「" + form.dataset.name + "」は " + what + " を借りられなくなりました。",
      reload: function () {
        return loadMembers({ clearBanDraftId: id });
      }
    });
  }

  function onMembersClick(e) {
    var btn = e.target.closest ? e.target.closest("button[data-action]") : null;
    if (!btn || btn.disabled) return;
    var id = btn.dataset.memberId;
    var name = btn.dataset.name;

    if (btn.dataset.action === "toggle-member") {
      var wasActive = btn.dataset.active === "1";
      if (wasActive && !window.confirm("「" + name + "」を一時停止します。再開するまでログインできません。よろしいですか？")) {
        return;
      }
      runAction({
        method: "PATCH",
        path: memberPath(id),
        body: { is_active: !wasActive },
        success: "「" + name + "」を" + (wasActive ? "一時停止" : "再開") + "しました。",
        reload: function () {
          return Promise.all([loadMembers(), loadReservations()]);
        }
      });
    } else if (btn.dataset.action === "delete-member") {
      if (!window.confirm("「" + name + "」を一覧から削除します。ログインできなくなり、有効な予約は取り消されます（貸出の記録は残ります）。よろしいですか？")) {
        return;
      }
      runAction({
        method: "DELETE",
        path: memberPath(id),
        success: function (data) {
          return "「" + name + "」を削除しました。" +
            (data.cancelled_reservations ? "予約 " + data.cancelled_reservations + " 件を取り消しました。" : "");
        },
        onSuccess: function () {
          delete state.openMembers[id];
        },
        reload: function () {
          return Promise.all([loadMembers(), loadReservations(), loadEquipment()]);
        }
      });
    } else if (btn.dataset.action === "unban") {
      runAction({
        method: "DELETE",
        path: memberPath(id, "/bans/" + encodeURIComponent(btn.dataset.banId)),
        success: "「" + name + "」の " + btn.dataset.label + " の貸出制限を解除しました。",
        reload: loadMembers
      });
    }
  }

  // ---------- 起動 ----------

  function loadAll() {
    return Promise.all([loadLoans(), loadReservations(), loadEquipment(), loadMembers(), loadCategories()]);
  }

  // ---------- セクションの開閉 ----------
  // 開閉の状態は localStorage に保存する（既定は開いた状態）。保存できない環境では、その場の開閉だけ動く。
  var SECTION_KEY_PREFIX = "admin-section:";

  function readSectionOpen(key) {
    try {
      return localStorage.getItem(SECTION_KEY_PREFIX + key) !== "closed";
    } catch (e) {
      return true;
    }
  }

  function writeSectionOpen(key, open) {
    try {
      localStorage.setItem(SECTION_KEY_PREFIX + key, open ? "open" : "closed");
    } catch (e) {
      // 保存できなくても、画面の開閉は続けて動かす
    }
  }

  function applySectionOpen(btn, body, open) {
    btn.setAttribute("aria-expanded", open ? "true" : "false");
    body.hidden = !open;
  }

  function setupSectionToggles() {
    Array.prototype.forEach.call(document.querySelectorAll(".section-toggle"), function (btn) {
      var body = $(btn.getAttribute("aria-controls"));
      if (!body) return;
      var key = btn.dataset.section;
      applySectionOpen(btn, body, readSectionOpen(key));
      btn.addEventListener("click", function () {
        var open = btn.getAttribute("aria-expanded") !== "true";
        applySectionOpen(btn, body, open);
        writeSectionOpen(key, open);
      });
    });
  }

  function init() {
    setupSectionToggles();
    el.boot = $("boot");
    el.guest = $("view-guest");
    el.guestMessage = $("guest-message");
    el.denied = $("view-denied");
    el.deniedMessage = $("denied-message");
    el.admin = $("view-admin");
    el.toast = $("toast");
    el.maint = $("maintenance");
    el.maintReload = $("maint-reload");
    el.maintReload.addEventListener("click", function () { location.reload(); });
    el.loansStatus = $("loans-status");
    el.loansList = $("loans-list");
    el.reservationsStatus = $("reservations-status");
    el.reservationsList = $("reservations-list");
    el.addForm = $("equipment-form");
    el.categoryNewField = $("category-new-field");
    el.categoryNew = $("category-new");
    el.photoPreview = $("equipment-photo-preview");
    el.categoriesStatus = $("categories-status");
    el.categoriesList = $("categories-list");
    el.equipmentStatus = $("equipment-status");
    el.equipmentList = $("equipment-list");
    el.membersStatus = $("members-status");
    el.membersList = $("members-list");
    el.memberForm = $("member-form");
    el.deleteSheet = $("delete-sheet");
    el.deleteTarget = $("delete-target");
    el.deleteCancel = $("delete-cancel-btn");
    el.deleteConfirm = $("delete-confirm-btn");

    el.loansList.addEventListener("click", onLoansClick);
    el.reservationsList.addEventListener("click", onReservationsClick);
    el.membersList.addEventListener("click", onMembersClick);
    el.membersList.addEventListener("submit", onMembersSubmit);
    el.memberForm.addEventListener("submit", onMemberAddSubmit);
    el.addForm.addEventListener("submit", onAddSubmit);
    el.addForm.addEventListener("change", onCategoryChange);
    el.addForm.addEventListener("change", onAddPhotoChange);
    el.categoriesList.addEventListener("click", onCategoriesClick);
    el.equipmentList.addEventListener("submit", onEquipmentSave);
    el.equipmentList.addEventListener("click", onEquipmentClick);
    el.equipmentList.addEventListener("change", onImageChange);
    el.deleteSheet.addEventListener("close", onDeleteSheetClosed);
    // 送信中は Esc でも閉じさせない（応答が返ってから閉じる）
    el.deleteSheet.addEventListener("cancel", function (e) {
      if (state.busy) e.preventDefault();
    });
    el.deleteCancel.addEventListener("click", function () {
      if (!state.busy) el.deleteSheet.close();
    });
    el.deleteConfirm.addEventListener("click", submitDelete);

    api("/api/me").then(function (me) {
      state.me = me;
      if (!me.is_admin) return showDenied("管理者権限がありません");
      showView("admin");
      loadAll();
    }, function (e) {
      if (e.status === 401) return showGuest("");
      // 無効化された部員（403）などは理由をそのまま出す
      showDenied(e.userMessage);
    });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
