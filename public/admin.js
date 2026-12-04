// 機材貸出 管理画面（素の JavaScript・外部ライブラリなし）
// API から来た文字列は必ず textContent / value で扱う（innerHTML は使わない）。
// 権限の判定と入力の検証はサーバー側で行う。ここの検証は利用者への補助。
(function () {
  "use strict";

  var STATUS_LABEL = {
    available: "貸出可能",
    lent: "貸出中",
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
  var SESSION_EXPIRED = "セッションが切れました。Discordでログインし直してください。";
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
    openEditors: {}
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

  function makeError(status, message) {
    var err = new Error(message);
    err.status = status;
    err.userMessage = message;
    return err;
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
    });
  }

  // ---------- 貸出中の一覧 ----------

  function loadLoans() {
    setStatus(el.loansStatus, "読み込み中…");
    return api("/api/admin/loans").then(renderLoans, function (e) {
      failSection(e, el.loansList, el.loansStatus);
    });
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
        // 返却で機材の状態も変わるので、機材管理の一覧も読み直す
        return Promise.all([loadLoans(), loadEquipment()]);
      }
    });
  }

  // ---------- 機材管理 ----------

  // 入力欄の値を name で取り出す（前後の空白は除く）
  function readField(form, name) {
    var field = form.querySelector('[name="' + name + '"]');
    return field ? field.value.trim() : "";
  }

  function loadEquipment() {
    setStatus(el.equipmentStatus, "読み込み中…");
    return api("/api/equipment").then(renderEquipment, function (e) {
      failSection(e, el.equipmentList, el.equipmentStatus);
    });
  }

  function renderEquipment(items) {
    clearList(el.equipmentList);
    if (!items.length) {
      setStatus(el.equipmentStatus, "機材はまだ登録されていません。上のフォームから追加できます。");
      return;
    }
    setStatus(el.equipmentStatus, "");
    items.forEach(function (item) {
      el.equipmentList.appendChild(buildEquipmentCard(item));
    });
    el.equipmentList.hidden = false;
  }

  function labelled(caption, input) {
    var label = make("label", "field");
    label.appendChild(make("span", "", caption));
    label.appendChild(input);
    return label;
  }

  function textInput(name, value) {
    var input = make("input");
    input.type = "text";
    input.name = name;
    input.value = value;
    input.autocomplete = "off";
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
    file.setAttribute("aria-label", item.name + (item.has_image ? "の画像を差し替える" : "の画像を選ぶ"));
    pick.appendChild(file);
    pick.appendChild(make("span", "btn btn-ghost", item.has_image ? "画像を差し替える" : "画像を選ぶ"));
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
    head.appendChild(make("h3", "card-name", item.name));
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
    form.appendChild(labelled("名前", textInput("name", item.name)));
    form.appendChild(labelled("種類", textInput("category", item.category)));
    form.appendChild(labelled("備考", textInput("note", item.note || "")));
    form.appendChild(labelled("状態", conditionSelect(condition)));

    var save = make("button", "btn btn-primary", "保存する");
    save.type = "submit";
    save.dataset.action = "save-equipment";
    save.setAttribute("aria-label", item.name + "の変更を保存する");
    form.appendChild(save);

    details.appendChild(form);
    li.appendChild(details);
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
    return api("/api/categories").then(renderCategories, function (e) {
      if (e.status === 401) return showGuest(SESSION_EXPIRED);
      fallbackCategoryText();
    });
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

  function resetAddForm() {
    el.addForm.reset();
    toggleNewCategory(false);
  }

  // 追加フォーム
  function onAddSubmit(e) {
    e.preventDefault();
    if (state.busy) return;
    var form = el.addForm;
    var body = {
      id: readField(form, "id"), // 空欄ならサーバーが自動で割り当てる
      name: readField(form, "name"),
      category: readCategory(form),
      note: readField(form, "note")
    };
    if (body.id && !ID_PATTERN.test(body.id)) {
      return showToast("機材 ID は半角英数字と - _ の 1〜32 文字で入力してください。", "error");
    }
    if (!body.name) return showToast("名前を入力してください。", "error");
    if (!body.category) return showToast("種類を入力してください。", "error");

    runAction({
      method: "POST",
      path: "/api/admin/equipment",
      body: body,
      success: function (row) {
        return "「" + row.name + "」を追加しました（ID: " + row.id + "）。";
      },
      onSuccess: resetAddForm,
      reload: function () {
        // 新しい種類が増えていることがあるので、選択肢も読み直す
        return Promise.all([loadEquipment(), loadCategories()]);
      }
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
      condition: readField(form, "condition")
    };
    if (!body.name) return showToast("名前を入力してください。", "error");
    if (!body.category) return showToast("種類を入力してください。", "error");

    runAction({
      method: "PATCH",
      path: "/api/admin/equipment/" + encodeURIComponent(form.dataset.equipmentId),
      body: body,
      success: "「" + body.name + "」を保存しました。",
      reload: loadEquipment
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
    if (!btn || btn.disabled || btn.dataset.action !== "delete-image") return;
    if (!window.confirm("「" + btn.dataset.name + "」の画像を削除します。よろしいですか？")) return;

    runAction({
      method: "DELETE",
      path: "/api/admin/equipment/" + encodeURIComponent(btn.dataset.equipmentId) + "/image",
      success: "「" + btn.dataset.name + "」の画像を削除しました。",
      reload: loadEquipment
    });
  }

  // ---------- 部員管理 ----------

  function loadMembers() {
    setStatus(el.membersStatus, "読み込み中…");
    return api("/api/admin/members").then(renderMembers, function (e) {
      failSection(e, el.membersList, el.membersStatus);
    });
  }

  function renderMembers(members) {
    clearList(el.membersList);
    if (!members.length) {
      setStatus(el.membersStatus, "部員はまだ登録されていません。");
      return;
    }
    setStatus(el.membersStatus, "");
    members.forEach(function (m) {
      el.membersList.appendChild(buildMemberRow(m));
    });
    el.membersList.hidden = false;
  }

  function buildMemberRow(m) {
    var li = make("li", "row");
    var text = make("div", "row-text");
    text.appendChild(make("p", "row-name", m.name));
    text.appendChild(make("p", "row-meta", m.is_admin ? "管理者" : "部員"));
    text.appendChild(make("p", "row-meta", m.is_active ? "状態: 有効" : "状態: 無効"));
    li.appendChild(text);

    // 自分自身の行には切替ボタンを出さない（締め出し防止。サーバーでも拒否する）
    if (state.me && m.id === state.me.id) {
      text.appendChild(make("p", "row-meta", "（あなた）"));
      return li;
    }

    var b = make("button", "btn " + (m.is_active ? "btn-ghost" : "btn-primary"),
      m.is_active ? "無効にする" : "有効にする");
    b.type = "button";
    b.dataset.action = "toggle-member";
    b.dataset.memberId = String(m.id);
    b.dataset.name = m.name;
    b.dataset.active = m.is_active ? "1" : "0";
    b.setAttribute("aria-label", m.name + "を" + (m.is_active ? "無効にする" : "有効にする"));
    li.appendChild(b);
    return li;
  }

  function onMembersClick(e) {
    var btn = e.target.closest ? e.target.closest("button[data-action]") : null;
    if (!btn || btn.disabled || btn.dataset.action !== "toggle-member") return;

    var wasActive = btn.dataset.active === "1";
    if (wasActive && !window.confirm("「" + btn.dataset.name + "」を無効にします。無効の部員はログインできなくなります。よろしいですか？")) {
      return;
    }
    runAction({
      method: "PATCH",
      path: "/api/admin/members/" + encodeURIComponent(btn.dataset.memberId),
      body: { is_active: !wasActive },
      success: "「" + btn.dataset.name + "」を" + (wasActive ? "無効" : "有効") + "にしました。",
      reload: loadMembers
    });
  }

  // ---------- 起動 ----------

  function loadAll() {
    return Promise.all([loadLoans(), loadEquipment(), loadMembers(), loadCategories()]);
  }

  function init() {
    el.boot = $("boot");
    el.guest = $("view-guest");
    el.guestMessage = $("guest-message");
    el.denied = $("view-denied");
    el.deniedMessage = $("denied-message");
    el.admin = $("view-admin");
    el.toast = $("toast");
    el.loansStatus = $("loans-status");
    el.loansList = $("loans-list");
    el.addForm = $("equipment-form");
    el.categoryNewField = $("category-new-field");
    el.categoryNew = $("category-new");
    el.equipmentStatus = $("equipment-status");
    el.equipmentList = $("equipment-list");
    el.membersStatus = $("members-status");
    el.membersList = $("members-list");

    el.loansList.addEventListener("click", onLoansClick);
    el.membersList.addEventListener("click", onMembersClick);
    el.addForm.addEventListener("submit", onAddSubmit);
    el.addForm.addEventListener("change", onCategoryChange);
    el.equipmentList.addEventListener("submit", onEquipmentSave);
    el.equipmentList.addEventListener("click", onEquipmentClick);
    el.equipmentList.addEventListener("change", onImageChange);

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
