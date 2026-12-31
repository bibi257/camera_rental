// フロントエンド（public/datepicker.js・public/app.js・public/admin.js・public/admin.html）の回帰テスト。
// 対象: #51(UI), #52, #54, #55, #56, #57, #58, #59, #60
// 実行: npm test

import { createRunner } from './helpers.mjs';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';
import assert from 'node:assert/strict';

const here = dirname(fileURLToPath(import.meta.url));
const pub = (name) => readFileSync(join(here, '..', 'public', name), 'utf8');

const { test, run } = createRunner();

// #56: datepicker.js を軽量 DOM 上で実行し、月送り後のフォーカス復帰と dialog cancel ガードを検証する。
function createMiniDom() {
  let activeElement = null;
  class FakeEvent {
    constructor(type, opts = {}) {
      this.type = type;
      this.bubbles = !!opts.bubbles;
      this.cancelable = opts.cancelable !== false;
      this.defaultPrevented = false;
      this.propagationStopped = false;
      this.key = opts.key || '';
      this.target = null;
    }
    preventDefault() {
      this.defaultPrevented = true;
    }
    stopPropagation() {
      this.propagationStopped = true;
    }
  }
  class FakeElement {
    constructor(tag) {
      this.tagName = tag.toUpperCase();
      this.children = [];
      this.parentNode = null;
      this.attributes = {};
      this.dataset = {};
      this.listeners = {};
      this.hidden = false;
      this.disabled = false;
      this.className = '';
      this.tabIndex = 0;
      this._text = '';
      this._value = '';
      this.min = '';
      this.max = '';
      this.classList = {
        add: (...cls) => {
          const set = new Set(this.className.split(/\s+/).filter(Boolean));
          for (const c of cls) set.add(c);
          this.className = [...set].join(' ');
        },
        toggle: (c, on) => {
          const set = new Set(this.className.split(/\s+/).filter(Boolean));
          if (on) set.add(c);
          else set.delete(c);
          this.className = [...set].join(' ');
        },
        contains: (c) => this.className.split(/\s+/).includes(c),
      };
    }
    get textContent() {
      return this._text;
    }
    set textContent(v) {
      this._text = String(v);
      if (v === '') {
        if (activeElement && this.contains(activeElement)) activeElement = null;
        this.children = [];
      }
    }
    get lastChild() {
      return this.children[this.children.length - 1] || null;
    }
    appendChild(child) {
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    insertAdjacentElement(pos, node) {
      if (pos !== 'afterend' || !this.parentNode) return;
      const idx = this.parentNode.children.indexOf(this);
      node.parentNode = this.parentNode;
      this.parentNode.children.splice(idx + 1, 0, node);
    }
    setAttribute(k, v) {
      this.attributes[k] = String(v);
    }
    getAttribute(k) {
      return k in this.attributes ? this.attributes[k] : null;
    }
    hasAttribute(k) {
      return k in this.attributes;
    }
    addEventListener(type, fn) {
      (this.listeners[type] ||= []).push(fn);
    }
    dispatchEvent(ev) {
      ev.target = ev.target || this;
      let cur = this;
      while (cur) {
        for (const fn of cur.listeners[ev.type] || []) fn.call(cur, ev);
        if (!ev.bubbles || ev.propagationStopped) break;
        cur = cur.parentNode;
      }
      return !ev.defaultPrevented;
    }
    focus() {
      activeElement = this;
    }
    contains(node) {
      if (node === this) return true;
      return this.children.some((c) => c.contains(node));
    }
    closest(sel) {
      let cur = this;
      while (cur) {
        if (cur._matches(sel)) return cur;
        cur = cur.parentNode;
      }
      return null;
    }
    _matches(sel) {
      if (sel.startsWith('.cal-nav[data-nav="')) {
        const val = sel.slice(19, -2);
        return this.classList.contains('cal-nav') && this.dataset.nav === val;
      }
      if (sel.startsWith('.')) return this.classList.contains(sel.slice(1));
      if (sel.startsWith('[data-date="')) {
        const val = sel.slice(12, -2);
        return this.dataset.date === val;
      }
      return this.tagName === sel.toUpperCase();
    }
    querySelector(sel) {
      for (const c of this.children) {
        if (c._matches(sel)) return c;
        const found = c.querySelector(sel);
        if (found) return found;
      }
      return null;
    }
  }
  class FakeInput extends FakeElement {
    constructor() {
      super('input');
    }
    get value() {
      return this._value;
    }
    set value(v) {
      this._value = String(v);
    }
  }

  const dialog = new FakeElement('dialog');
  const label = new FakeElement('label');
  const caption = new FakeElement('span');
  caption.textContent = '借りる日';
  const input = new FakeInput();
  input.min = '2026-12-01';
  input.max = '2027-01-31';
  input.value = '2026-12-15';
  label.appendChild(caption);
  label.appendChild(input);
  dialog.appendChild(label);

  const document = {
    createElement: (tag) => (tag === 'input' ? new FakeInput() : new FakeElement(tag)),
    querySelectorAll: (sel) => (sel === 'input[type="date"]' ? [input] : []),
    get activeElement() {
      return activeElement;
    },
  };

  return {
    dialog,
    input,
    document,
    FakeEvent,
    HTMLInputElement: FakeInput,
  };
}

test('#56: datepicker 月送り後もフォーカスを保持し、端の月では選択日へ移り、cancel でシートを閉じない', () => {
  const env = createMiniDom();
  vm.runInNewContext(pub('datepicker.js'), {
    document: env.document,
    HTMLInputElement: env.HTMLInputElement,
    Event: env.FakeEvent,
    Date,
    Object,
    Array,
    Math,
    String,
  });

  const openBtn = env.dialog.querySelector('.date-button');
  const cal = env.dialog.querySelector('.cal');
  assert.ok(openBtn && cal);

  // カレンダーを開く
  openBtn.dispatchEvent(new env.FakeEvent('click', { bubbles: true }));
  assert.equal(cal.hidden, false);

  // 次の月（「›」）を押すと、2027年1月になり max=2027-01-31 のため next は disabled → 選択日にフォーカスが移る
  const nextBtn = cal.querySelector('.cal-nav[data-nav="next"]');
  assert.ok(nextBtn && !nextBtn.disabled);
  nextBtn.dispatchEvent(new env.FakeEvent('click', { bubbles: true }));
  assert.equal(cal.hidden, false);
  assert.equal(env.document.activeElement?.dataset?.date, '2027-01-15');

  // 前の月（「‹」）を押すと 2026年12月へ戻り、prev は disabled（min=2026-12-01）→ 選択日へ移る
  const prevBtn = cal.querySelector('.cal-nav[data-nav="prev"]');
  assert.ok(prevBtn && !prevBtn.disabled);
  prevBtn.dispatchEvent(new env.FakeEvent('click', { bubbles: true }));
  assert.equal(env.document.activeElement?.dataset?.date, '2026-12-15');

  // max を 2027-03-31 に広げた状態で「›」を押すと、押した「›」自身にフォーカスが残る
  env.input.max = '2027-03-31';
  cal.querySelector('.cal-nav[data-nav="next"]').dispatchEvent(new env.FakeEvent('click', { bubbles: true }));
  assert.equal(env.document.activeElement?.dataset?.nav, 'next');

  // カレンダー表示中に dialog の cancel（Esc）が飛んでも、シートは閉じずカレンダーだけが閉じる
  const cancelWhileOpen = new env.FakeEvent('cancel');
  env.dialog.dispatchEvent(cancelWhileOpen);
  assert.equal(cancelWhileOpen.defaultPrevented, true);
  assert.equal(cal.hidden, true);
  assert.equal(env.document.activeElement, openBtn);

  // カレンダーが閉じているときの cancel は止めない（シートを通常どおり閉じる）
  const cancelWhileClosed = new env.FakeEvent('cancel');
  env.dialog.dispatchEvent(cancelWhileClosed);
  assert.equal(cancelWhileClosed.defaultPrevented, false);
});

test('#54/#58/#59/#60: app.js の修正箇所が揃っている', () => {
  const src = pub('app.js');
  // #59: showGuest で開いている全 dialog を閉じる
  assert.match(src, /function showGuest[\s\S]*?querySelectorAll\("dialog\[open\]"\)/);
  // #54: 選べるカードに aria-pressed 付きの「選ぶ」/「選択中」ボタンがある
  assert.match(src, /dataset\.action = "pick"/);
  assert.match(src, /aria-pressed/);
  assert.match(src, /"選択中" : "選ぶ"/);
  // #58: state.selected に next_reservation を保持し、フォールバック参照する
  assert.match(src, /next_reservation: item \? item\.next_reservation \|\| null : null/);
  assert.match(src, /var next = item \? item\.next_reservation : s\.next_reservation/);
  // #60: 3シートすべてに guardSheetDuringBusy と reportSheetError を使う
  assert.match(src, /guardSheetDuringBusy\(el\.loanSheet\)/);
  assert.match(src, /guardSheetDuringBusy\(el\.dueSheet\)/);
  assert.match(src, /guardSheetDuringBusy\(el\.tempSheet\)/);
  assert.match(src, /function reportSheetError\(sheet, errorNode, message\)[\s\S]*?if \(!sheet\.open\) showToast\(message, "error"\)/);
});

test('#51(UI)/#52/#55/#57: admin.html と admin.js の修正箇所が揃っている', () => {
  const html = pub('admin.html');
  const src = pub('admin.js');
  // #51 UI: 有効な予約セクションと API 呼び出し・取消ボタン
  assert.match(html, /id="reservations-list"/);
  assert.match(src, /api\("\/api\/admin\/reservations"\)/);
  assert.match(src, /dataset\.action = "cancel-reservation"/);
  // #55: overdue の日本語表記と貸出一覧の返却日・超過表示
  assert.match(src, /overdue:\s*"返却超過"/);
  assert.match(src, /返却日未設定/);
  assert.match(src, /返却超過 /);
  // #52: 機材・部員カードの未保存ドラフト退避と復元
  assert.match(src, /function captureEquipmentDrafts\(clearId\)/);
  assert.match(src, /function restoreEquipmentDrafts\(drafts\)/);
  assert.match(src, /function captureMemberDrafts\(opts\)/);
  assert.match(src, /function restoreMemberDrafts\(drafts\)/);
  // #57: 編集保存で loadCategories、種類削除・代理返却で loadMembers を呼ぶ
  assert.match(src, /loadEquipment\(\{ clearDraftId: id \}\), loadCategories\(\)/);
  assert.match(src, /Promise\.all\(\[loadCategories\(\), loadEquipment\(\), loadMembers\(\)\]\)/);
  assert.match(src, /Promise\.all\(\[loadLoans\(\), loadEquipment\(\), loadMembers\(\)\]\)/);
});

await run('frontend-regressions');
