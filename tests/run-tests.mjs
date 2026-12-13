#!/usr/bin/env node
/**
 * 零依赖本地回归测试套件（纯内存模拟 DOM/存储/虚拟时钟，不访问任何真实课程网页）
 *
 * 覆盖：
 * 1. UTF-8 CSV 模板与转换器（成功、空行跳过、重复跳过、冲突检测、错行行号与原因）
 * 2. 旧版 JSON 兼容导入与禁止全站自动套用
 * 3. 选项乱序映射、缺题/不完整/冲突暂停（雨课堂 + 智慧树）
 * 4. 雨课堂严格匹配单题无提交填答回归 & 固定顺序模式显式勾选/题数校验
 * 5. 双平台两门课程隔离（配置、题库、运行状态互不串课，不猜测不同页面 ID）
 * 6. 智慧树返回列表两类修复：瞬时 0 不直接结束、同课程列表 query/hash 变化恢复、超时明确报错
 * 7. 本地构建脚本（通用 JSON / 旧格式 JSON / 预绑定与未绑定）
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { convertCsvToBank, SCHEMA_VERSION } from '../scripts/csv-to-bank.mjs';
import { normalizeUniversalBank, buildPlatformScript } from '../scripts/build-with-bank.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const YK_SRC = fs.readFileSync(path.join(ROOT, 'yuketang', '雨课堂章节答案助手.user.js'), 'utf8');
const ZHS_SRC = fs.readFileSync(path.join(ROOT, 'zhihuishu', '智慧树知识点助手.user.js'), 'utf8');

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`PASS  ${name}`);
  } catch (err) {
    results.push({ name, ok: false, error: err });
    console.error(`FAIL  ${name}\n  ${err.stack || err.message}`);
  }
}

// 轻量内存 DOM + 虚拟时钟沙箱（用于直接运行原 .user.js）
function createSandbox({ url, localStore = {}, sessionStore = {}, now = 1700000000000 }) {
  let currentTime = now;
  const intervals = [];
  const timeouts = [];
  const navigations = [];
  const clicked = [];

  const toKebab = s => String(s).replace(/[A-Z]/g, m => '-' + m.toLowerCase());

  class FakeClassList {
    constructor() { this.set = new Set(); }
    add(...c) { c.forEach(x => this.set.add(x)); }
    remove(...c) { c.forEach(x => this.set.delete(x)); }
    contains(c) { return this.set.has(c); }
    [Symbol.iterator]() { return this.set[Symbol.iterator](); }
  }

  class FakeElement {
    constructor(tag, opts = {}) {
      this.tagName = tag.toUpperCase();
      this.id = opts.id || '';
      this.type = opts.type || '';
      this.value = opts.value || '';
      this.checked = Boolean(opts.checked);
      this.attrs = { ...(opts.attrs || {}) };
      this.dataset = new Proxy({}, {
        get: (_, p) => this.attrs['data-' + toKebab(p)],
        set: (_, p, v) => { this.attrs['data-' + toKebab(p)] = String(v); return true; },
      });
      this.style = { cssText: '', display: '' };
      this.classList = new FakeClassList();
      (opts.classes || []).forEach(c => this.classList.add(c));
      this.children = [];
      this.parentElement = null;
      this.parentNode = null;
      this._text = opts.text || '';
      this._innerHTML = '';
      this._rect = opts.rect || { left: 400, top: 200, width: 100, height: 100, right: 500, bottom: 300 };
      this._style = {
        visibility: 'visible',
        display: 'block',
        opacity: '1',
        pointerEvents: 'auto',
        overflowX: 'visible',
        overflowY: 'visible',
        backgroundColor: 'rgba(0, 0, 0, 0)',
        cursor: 'default',
        ...(opts.computedStyle || {}),
      };
      this._visible = opts.visible !== undefined ? opts.visible : true;
      this.disabled = Boolean(opts.disabled);
      this.hidden = Boolean(opts.hidden);
      this.isConnected = true;
      this.onclick = null;
      this.onchange = null;
      this.ownerDocument = null;
    }
    get className() { return [...this.classList].join(' '); }
    set className(v) {
      this.classList.set.clear();
      String(v || '').split(/\s+/).filter(Boolean).forEach(c => this.classList.add(c));
    }
    get innerHTML() { return this._innerHTML; }
    set innerHTML(html) {
      this._innerHTML = String(html);
      this.children = [];
      const parseAttrs = raw => {
        const res = { attrs: {} };
        for (const m of raw.matchAll(/([a-zA-Z0-9_-]+)="([^"]*)"/g)) {
          if (m[1] === 'id') res.id = m[2];
          else if (m[1] === 'type') res.type = m[2];
          else if (m[1] === 'value') res.value = m[2];
          else if (m[1] === 'class') res.classes = m[2].split(/\s+/).filter(Boolean);
          else res.attrs[m[1]] = m[2];
        }
        if (/\bdisabled\b/.test(raw)) res.disabled = true;
        return res;
      };
      const addFromHtml = (str, parent) => {
        let idx = 0;
        while (idx < str.length) {
          const open = str.indexOf('<', idx);
          if (open === -1) break;
          const m = str.slice(open).match(/^<(strong|div|span|button|select|option|input|textarea|label|details|summary)\b([^>]*)>/);
          if (!m) { idx = open + 1; continue; }
          const tag = m[1];
          const meta = parseAttrs(m[2]);
          const el = new FakeElement(tag, meta);
          el.ownerDocument = this.ownerDocument;
          parent.append(el);
          const afterOpen = open + m[0].length;
          if (tag === 'input') { idx = afterOpen; continue; }
          let depth = 1, pos = afterOpen;
          const openRe = new RegExp(`<${tag}\\b[^>]*>`, 'g');
          const closeRe = new RegExp(`</${tag}>`, 'g');
          while (depth > 0) {
            openRe.lastIndex = pos; closeRe.lastIndex = pos;
            const no = openRe.exec(str);
            const nc = closeRe.exec(str);
            if (!nc) { pos = str.length; break; }
            if (no && no.index < nc.index) { depth++; pos = no.index + no[0].length; }
            else {
              depth--; pos = nc.index + nc[0].length;
              if (depth === 0) {
                const inner = str.slice(afterOpen, nc.index);
                if (inner.includes('<')) addFromHtml(inner, el);
                else el._text = inner;
              }
            }
          }
          idx = pos;
        }
      };
      addFromHtml(this._innerHTML, this);
    }
    get textContent() {
      if (this.children.length === 0) return this._text;
      return this._text + this.children.map(c => c.textContent).join('');
    }
    set textContent(v) { this._text = String(v ?? ''); this.children = []; }
    get innerText() {
      if (!this._visible) return '';
      if (this.children.length === 0) return this._text;
      return [this._text, ...this.children.map(c => c.innerText)].filter(Boolean).join('\n');
    }
    append(...nodes) {
      for (const n of nodes) {
        n.parentElement = this; n.parentNode = this; n.isConnected = true;
        if (this.ownerDocument) n.ownerDocument = this.ownerDocument;
        this.children.push(n);
      }
    }
    replaceChildren(...nodes) {
      for (const old of this.children) {
        old.parentElement = null;
        old.parentNode = null;
      }
      this.children = [];
      this.append(...nodes);
    }
    remove() {
      if (this.parentElement) {
        this.parentElement.children = this.parentElement.children.filter(c => c !== this);
        this.parentElement = this.parentNode = null;
      }
    }
    contains(other) {
      for (let c = other; c; c = c.parentElement) if (c === this) return true;
      return false;
    }
    setAttribute(k, v) { this.attrs[k] = String(v); }
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; }
    getClientRects() { return this._visible && !this.hidden ? [this._rect] : []; }
    getBoundingClientRect() { return this._rect; }
    scrollIntoView() {}
    dispatchEvent() {}
    click() {
      clicked.push(this);
      if (typeof this.onclick === 'function') this.onclick();
    }
    matches(sel) {
      return sel.split(',').map(s => s.trim()).some(p => {
        if (p === '*' || p === 'body *') return true;
        if (p.includes(' ')) {
          const parts = p.split(/\s+/);
          const last = parts.pop();
          if (!this.matches(last)) return false;
          for (let cur = this.parentElement; cur; cur = cur.parentElement) {
            if (cur.matches(parts.join(' '))) return true;
          }
          return false;
        }
        if (p.startsWith('#')) return this.id === p.slice(1);
        if (p.startsWith('.')) return this.classList.contains(p.slice(1));
        if (p.includes('[')) {
          const idx = p.indexOf('[');
          const tagPart = p.slice(0, idx);
          const attrPart = p.slice(idx);
          if (tagPart && !this.matches(tagPart)) return false;
          const m = attrPart.match(/^\[([^=\]]+)(?:="([^"]*)")?\]$/);
          if (!m) return false;
          if (m[1] === 'type') return this.type === m[2];
          if (m[2] === undefined) return this.getAttribute(m[1]) !== null;
          return this.getAttribute(m[1]) === m[2];
        }
        if (p.includes('.')) {
          const [t, ...cls] = p.split('.');
          return (!t || this.tagName.toLowerCase() === t.toLowerCase()) && cls.every(c => this.classList.contains(c));
        }
        return this.tagName.toLowerCase() === p.toLowerCase();
      });
    }
    closest(sel) {
      for (let c = this; c; c = c.parentElement) if (c.matches(sel)) return c;
      return null;
    }
    querySelectorAll(sel) {
      const out = [];
      const walk = n => { for (const c of n.children) { if (c.matches(sel)) out.push(c); walk(c); } };
      walk(this);
      return out;
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  }

  const doc = {
    body: null,
    defaultView: null,
    createElement(tag) { const el = new FakeElement(tag); el.ownerDocument = doc; return el; },
    getElementById(id) { return doc.body.querySelector('#' + id); },
    querySelectorAll: sel => doc.body.querySelectorAll(sel),
    querySelector: sel => doc.body.querySelector(sel),
    elementFromPoint(x, y) {
      let hit = doc.body;
      const walk = n => {
        for (const c of n.children) {
          if (c._visible && !c.hidden) {
            const r = c.getBoundingClientRect();
            if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) hit = c;
            walk(c);
          }
        }
      };
      walk(doc.body);
      return hit;
    },
  };
  doc.body = new FakeElement('body', { rect: { left: 0, top: 0, width: 1200, height: 800, right: 1200, bottom: 800 } });
  doc.body.ownerDocument = doc;

  let curUrl = new URL(url);
  const locationObj = {
    get href() { return curUrl.href; },
    get origin() { return curUrl.origin; },
    get host() { return curUrl.host; },
    get pathname() { return curUrl.pathname; },
    get search() { return curUrl.search; },
    get hash() { return curUrl.hash; },
    assign(v) { navigations.push(v); },
  };
  const makeStorage = obj => ({
    getItem: k => Object.prototype.hasOwnProperty.call(obj, k) ? obj[k] : null,
    setItem: (k, v) => { obj[k] = String(v); },
    removeItem: k => { delete obj[k]; },
  });
  const RealDate = Date;
  class FakeDate extends RealDate {
    constructor(...a) { super(...(a.length ? a : [currentTime])); }
    static now() { return currentTime; }
  }
  const sandbox = {
    console, URL, Date: FakeDate, Math, JSON, Map, Set, Array, Object, String, Number, Boolean, RegExp, Error, TypeError, Promise, Symbol,
    innerWidth: 1200, innerHeight: 800,
    location: locationObj,
    document: doc,
    localStorage: makeStorage(localStore),
    sessionStorage: makeStorage(sessionStore),
    getComputedStyle: el => el._style,
    MouseEvent: class MouseEvent { constructor(t, o) { this.type = t; Object.assign(this, o); } },
    setInterval(fn, ms) { const r = { fn, ms, next: currentTime + ms }; intervals.push(r); return r; },
    setTimeout(fn, ms) { const r = { fn, ms, at: currentTime + ms, done: false }; timeouts.push(r); return r; },
  };
  sandbox.window = sandbox; sandbox.self = sandbox; sandbox.top = sandbox;
  doc.defaultView = sandbox;

  const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
  async function advance(ms) {
    const target = currentTime + ms;
    while (true) {
      let nextEvent = target + 1;
      for (const t of timeouts) if (!t.done && t.at <= target && t.at < nextEvent) nextEvent = t.at;
      for (const iv of intervals) if (iv.next <= target && iv.next < nextEvent) nextEvent = iv.next;
      if (nextEvent > target) break;
      currentTime = nextEvent;
      for (const t of timeouts) if (!t.done && t.at <= currentTime) { t.done = true; t.fn(); await flush(); }
      for (const iv of intervals) if (iv.next <= currentTime) { iv.next += iv.ms; iv.fn(); await flush(); }
    }
    currentTime = target;
  }

  return {
    sandbox, doc, localStore, sessionStore, navigations, clicked, advance, flush,
    setUrl: u => { curUrl = new URL(u); },
    now: () => currentTime,
    makeEl: (tag, opts) => { const el = new FakeElement(tag, opts); el.ownerDocument = doc; return el; },
  };
}

function buildYuketangQuestionDom(env, { courseTitle, chapterTitle = '第一章作业', number = 1, kindLabel = '单选题', stem, options, total = 3, encrypted = false }) {
  const header = env.makeEl('div', { text: courseTitle });
  const unit = env.makeEl('div', { classes: ['learning-space-control-unit'] });
  unit.append(env.makeEl('div', { classes: ['unit-title'], text: chapterTitle }));
  const counter = env.makeEl('div', { text: `1 / ${total} 题` });

  const item = env.makeEl('div', { classes: ['subject-item'] });
  item.append(env.makeEl('div', { classes: ['item-type'], text: `${number}. ${kindLabel}` }));
  const body = env.makeEl('div', { classes: ['problem-body'], text: stem });
  if (encrypted) body.append(env.makeEl('span', { classes: ['xuetangx-com-encrypted-font'], text: '加密' }));
  item.append(body);

  const isMulti = kindLabel.includes('多选');
  const labelMap = {};
  for (const [letter, optText] of Object.entries(options)) {
    const label = env.makeEl('label', { classes: [isMulti ? 'el-checkbox' : 'el-radio'] });
    const input = env.makeEl('input', { type: isMulti ? 'checkbox' : 'radio', value: letter });
    const txt = env.makeEl('span', { classes: [isMulti ? 'checkboxText' : 'radioText'], text: optText });
    label.onclick = () => {
      if (isMulti) {
        input.checked = !input.checked;
        if (input.checked) label.classList.add('is-checked');
        else label.classList.remove('is-checked');
      } else {
        for (const other of Object.values(labelMap)) {
          other.input.checked = false;
          other.label.classList.remove('is-checked');
        }
        input.checked = true;
        label.classList.add('is-checked');
      }
    };
    label.append(input, txt);
    item.append(label);
    labelMap[letter] = { label, input };
  }

  const submitBtn = env.makeEl('button', { text: '提交' });
  const nextBtn = env.makeEl('button', { text: '下一题' });
  env.doc.body.append(header, unit, counter, item, submitBtn, nextBtn);
  return { labelMap, submitBtn, nextBtn };
}

function buildZhsQuestionDom(env, { number = 1, kindLabel = '单选题', stem, options }) {
  const ul = env.makeEl('ul', { classes: ['question-item'] });
  ul.append(env.makeEl('span', { text: kindLabel }));
  ul.append(env.makeEl('div', { classes: ['quest-title'], text: `${number}. ${stem}` }));
  const rows = {};
  for (const [letter, optText] of Object.entries(options)) {
    const li = env.makeEl('li', { text: `${letter}. ${optText}` });
    li.onclick = () => {
      if (kindLabel === '多选题') {
        if (li.classList.contains('is-checked')) li.classList.remove('is-checked');
        else li.classList.add('is-checked');
      } else {
        for (const other of Object.values(rows)) other.classList.remove('is-checked');
        li.classList.add('is-checked');
      }
    };
    ul.append(li);
    rows[letter] = li;
  }
  env.doc.body.append(ul);
  return { ul, rows };
}

// =========================================================================
// 1. CSV 模板与转换器测试（正常 + 错行 + 空行跳过 + 重复跳过 + 冲突）
// =========================================================================
await test('CSV 模板转换：UTF-8 BOM 模板输出 schemaVersion=2 且选择题字母转选项文字', () => {
  const csv = fs.readFileSync(path.join(ROOT, 'templates', 'question-bank.template.csv'), 'utf8');
  assert.equal(csv.charCodeAt(0), 0xFEFF, '模板应包含 UTF-8 BOM 以便 Excel 正常打开');
  const { bank, report } = convertCsvToBank(csv, { title: '模板测试' });
  assert.equal(bank.schemaVersion, SCHEMA_VERSION);
  assert.equal(report.succeededCount, 3);
  assert.equal(report.errors.length, 0);
  assert.equal(report.conflicts.length, 0);
  assert.deepEqual(bank.questions[0].answers, ['虚构选项甲']);
  assert.deepEqual(bank.questions[1].answers, ['虚构多选一', '虚构多选三']);
  assert.deepEqual(bank.questions[2].answers, ['对']);
  assert.equal(bank.questions[0].chapter, 1);
  assert.equal(bank.questions[0].number, 1);
});

await test('CSV 转换器：准确报告成功、空行/重复跳过、冲突和各类错行的行号与原因', () => {
  const dirtyCsv = [
    '题型,题干,选项A,选项B,选项C,选项D,答案,章节,原题号',
    '单选,有效题1,甲,乙,丙,,A,1,1',            // line 2: 成功
    ',,,,,,,,',                                // line 3: 空行跳过
    '单选,有效题1,丙,甲,乙,,B,1,2',            // line 4: 与第2行完全重复（顺序不同但集合与答案一致）-> 跳过
    '单选,冲突题,甲,乙,,,A,2,1',               // line 5: 先进入，将被第6行标为冲突并剔除
    '单选,冲突题,甲,乙,,,B,2,2',               // line 6: 冲突（涉及第5行）
    '填空,无效题型题,甲,乙,,,A,,',              // line 7: 错误（无效题型）
    '单选,单选多字母,甲,乙,,,AB,,',             // line 8: 错误（单选多字母）
    '多选,答案越界,甲,乙,,,AD,,',              // line 9: 错误（D不存在）
    '判断,判断无效答案,对,错,,,也许,,',         // line 10: 错误（判断无效答案）
    '单选,章节非法,甲,乙,,,A,0,1',             // line 11: 错误（章节非正整数）
    '多选,有效题2,一,二,三,,BC,3,1',            // line 12: 成功
  ].join('\n');

  const { bank, report } = convertCsvToBank(dirtyCsv);
  assert.equal(report.succeededCount, 2, '剔除冲突与错行后应仅剩 2 道有效题');
  assert.equal(bank.questions.length, 2);
  assert.deepEqual(report.skipped.map(x => x.line), [3, 4]);
  assert.equal(report.conflicts.length, 1);
  assert.equal(report.conflicts[0].line, 6);
  assert.equal(report.conflicts[0].relatedLine, 5);
  assert.deepEqual(report.errors.map(x => x.line), [7, 8, 9, 10, 11]);
});

// =========================================================================
// 2. 旧格式 JSON 兼容转换（雨课堂旧格式 + 智慧树旧数组）
// =========================================================================
await test('旧格式 JSON 兼容：normalizeUniversalBank 兼容雨课堂旧格式与智慧树旧数组', () => {
  const legacyYuketang = {
    answers: { 1: 'A T' },
    questionBank: [
      { chapter: 1, number: 1, type: 'single', question: '旧单选', options: { A: '项1', B: '项2' }, answerLetters: ['A'], answerTexts: ['项1'] },
      { chapter: 1, number: 2, type: 'judgement', question: '旧判断', options: {}, answerBoolean: true, answerTexts: ['正确'] },
    ],
  };
  const normYk = normalizeUniversalBank(legacyYuketang);
  assert.equal(normYk.schemaVersion, 2);
  assert.equal(normYk.questions.length, 2);
  assert.deepEqual(normYk.chapterAnswers['1'], ['A', 'T']);

  const legacyZhs = [
    { number: 1, type: '单选', question: '旧智慧树单选', options: { A: '对项', B: '错项' }, answers: ['对项'] },
  ];
  const normZhs = normalizeUniversalBank(legacyZhs);
  assert.equal(normZhs.schemaVersion, 2);
  assert.equal(normZhs.questions[0].type, 'single');
  assert.deepEqual(normZhs.questions[0].answers, ['对项']);
});

// =========================================================================
// 3. 雨课堂：课程隔离 + 旧格式显式绑定 + 乱序严格匹配填当前题（无提交）+ 冲突/加密/固定顺序校验
// =========================================================================
await test('雨课堂：两门课程隔离、乱序严格匹配无提交填答、冲突/加密暂停与固定顺序守门', async () => {
  const ls = {};
  const bankA = {
    schemaVersion: 2,
    title: '课程甲题库',
    questions: [
      { type: 'single', question: '课程甲单选题', options: { A: '正确答案甲', B: '干扰项甲', C: '干扰项乙' }, answers: ['正确答案甲'], chapter: 1, number: 1, answerLetters: ['A'] },
      { type: 'single', question: '冲突测试题', options: { A: '选项一', B: '选项二' }, answers: ['选项一'] },
      { type: 'single', question: '冲突测试题', options: { A: '选项一', B: '选项二' }, answers: ['选项二'] },
    ],
  };
  const legacyBankB = {
    answers: { 1: 'B' },
    questionBank: [
      { chapter: 1, number: 1, type: 'single', question: '课程乙单选题', options: { A: '乙错', B: '乙对' }, answerLetters: ['B'], answerTexts: ['乙对'] },
    ],
  };

  // 页面 A：新建课程甲并绑定 bankA，题面选项乱序（正确答案甲在 C）
  const envA = createSandbox({ url: 'https://demo.yuketang.cn/v2/web/studentCards/10', localStore: ls });
  const domA = buildYuketangQuestionDom(envA, {
    courseTitle: '示例课程甲全称',
    stem: '课程甲单选题',
    options: { A: '干扰项乙', B: '干扰项甲', C: '正确答案甲' },
    total: 3,
  });
  vm.runInContext(YK_SRC, vm.createContext(envA.sandbox));

  // 默认固定顺序按钮应禁用
  assert.equal(envA.doc.querySelector('#ca-fixed-order-enable').checked, false);
  assert.equal(envA.doc.querySelector('#ca-single').disabled, true);
  assert.equal(envA.doc.querySelector('#ca-start').disabled, true);

  // 创建课程甲配置并导入 bankA
  envA.doc.querySelector('#ca-course-name').value = '课程甲';
  envA.doc.querySelector('#ca-course-text').value = '示例课程甲全称';
  envA.doc.querySelector('#ca-save-course').click();
  await envA.doc.querySelector('#ca-bank-file').onchange({ target: { files: [{ name: 'bankA.json', text: async () => JSON.stringify(bankA) }] } });

  // 只读试匹配：乱序映射到 C，不点击任何选项或提交
  envA.doc.querySelector('#ca-match').click();
  assert.match(envA.doc.querySelector('#ca-match-result').textContent, /应对应：C/);
  assert.equal(domA.labelMap.C.input.checked, false, '试匹配不应勾选选项');

  // 显式入口：按题库匹配填当前题（不提交）-> 勾选 C，且绝不点击提交或下一题
  const clicksBeforeFill = envA.clicked.length;
  envA.doc.querySelector('#ca-bank-fill').click();
  await envA.advance(400);
  assert.equal(domA.labelMap.C.input.checked, true, '严格匹配填写应选中乱序后的 C');
  assert.equal(envA.clicked.slice(clicksBeforeFill).includes(domA.submitBtn), false, '严禁触发提交按钮');
  assert.equal(envA.clicked.slice(clicksBeforeFill).includes(domA.nextBtn), false, '严禁触发下一题按钮');

  // 固定顺序模式守门：勾选启用但题数不吻合（页面共3题，bankA仅有1题有chapter/number，不构成3题答案表）
  envA.doc.querySelector('#ca-fixed-order-enable').checked = true;
  envA.doc.querySelector('#ca-fixed-order-enable').onchange();
  envA.doc.querySelector('#ca-single').click();
  await envA.advance(100);
  assert.match(envA.doc.querySelector('#ca-status').textContent, /题数不吻合/);

  // 页面 B（课程乙）：不能自动套用课程甲题库；若强行选课程甲执行将拦截串课
  const envB = createSandbox({ url: 'https://demo.yuketang.cn/v2/web/studentCards/20', localStore: ls });
  buildYuketangQuestionDom(envB, {
    courseTitle: '示例课程乙全称',
    stem: '课程乙单选题',
    options: { A: '乙对', B: '乙错' },
    total: 1,
  });
  vm.runInContext(YK_SRC, vm.createContext(envB.sandbox));
  assert.equal(envB.doc.querySelector('#ca-course').value, '', '进入未绑定课程乙不应自动选中课程甲');

  // 强行选中课程甲并点试匹配 -> 必须报错防串课
  const courseAId = Object.keys(JSON.parse(ls['oss-yuketang-courses-v2']))[0];
  envB.doc.querySelector('#ca-course').value = courseAId;
  envB.doc.querySelector('#ca-course').onchange();
  envB.doc.querySelector('#ca-match').click();
  assert.match(envB.doc.querySelector('#ca-match-result').textContent, /防止串课/);

  // 为课程乙建独立配置并导入旧格式 legacyBankB -> 隔离生效
  envB.doc.querySelector('#ca-course-name').value = '课程乙';
  envB.doc.querySelector('#ca-course-text').value = '示例课程乙全称';
  envB.doc.querySelector('#ca-save-course').click();
  await envB.doc.querySelector('#ca-bank-file').onchange({ target: { files: [{ name: 'legacyB.json', text: async () => JSON.stringify(legacyBankB) }] } });
  envB.doc.querySelector('#ca-match').click();
  assert.match(envB.doc.querySelector('#ca-match-result').textContent, /应对应：A/);

  // 冲突题与字体加密题：均必须暂停且零勾选
  const envConflict = createSandbox({ url: 'https://demo.yuketang.cn/v2/web/studentCards/10', localStore: ls });
  const domC = buildYuketangQuestionDom(envConflict, {
    courseTitle: '示例课程甲全称',
    stem: '冲突测试题',
    options: { A: '选项一', B: '选项二' },
    total: 3,
  });
  vm.runInContext(YK_SRC, vm.createContext(envConflict.sandbox));
  envConflict.doc.querySelector('#ca-bank-fill').click();
  await envConflict.advance(200);
  assert.match(envConflict.doc.querySelector('#ca-match-result').textContent, /冲突/);
  assert.equal(domC.labelMap.A.input.checked, false);
  assert.equal(domC.labelMap.B.input.checked, false);

  const envEnc = createSandbox({ url: 'https://demo.yuketang.cn/v2/web/studentCards/10', localStore: ls });
  const domE = buildYuketangQuestionDom(envEnc, {
    courseTitle: '示例课程甲全称',
    stem: '课程甲单选题',
    options: { A: '干扰项乙', B: '干扰项甲', C: '正确答案甲' },
    total: 3,
    encrypted: true,
  });
  vm.runInContext(YK_SRC, vm.createContext(envEnc.sandbox));
  envEnc.doc.querySelector('#ca-bank-fill').click();
  await envEnc.advance(200);
  assert.match(envEnc.doc.querySelector('#ca-match-result').textContent, /字体加密/);
  assert.equal(domE.labelMap.C.input.checked, false);
});

// =========================================================================
// 3b. 雨课堂回归：直接顶层打开 /v2/web/iframe-exercise/ 防同域跨课固定题号写入 + 正常主作业页 + 特殊字符纯文本渲染
// =========================================================================
await test('雨课堂回归：直接 /v2/web/iframe-exercise/ 拒绝同域跨课固定题号与写入（零点击零提交）、保留只读试匹配；正常主作业页可用', async () => {
  const ls = {};
  const bankA = {
    schemaVersion: 2,
    title: '课程甲3题库',
    questions: [
      { type: 'single', question: '课程甲第1题', options: { A: '甲1对', B: '甲1错' }, answers: ['甲1对'], chapter: 1, number: 1, answerLetters: ['A'] },
      { type: 'single', question: '课程甲第2题', options: { A: '甲2错', B: '甲2对' }, answers: ['甲2对'], chapter: 1, number: 2, answerLetters: ['B'] },
      { type: 'judgement', question: '课程甲第3题', options: { A: '对', B: '错' }, answers: ['对'], answerBoolean: true, chapter: 1, number: 3 },
    ],
  };

  // 1) 在正常主作业页建立课程甲并导入 3 题题库
  const envMain = createSandbox({ url: 'https://demo.yuketang.cn/v2/web/studentCards/100', localStore: ls });
  const domMain = buildYuketangQuestionDom(envMain, {
    courseTitle: '示例课程甲全称',
    chapterTitle: '第一章作业',
    number: 1,
    kindLabel: '单选题',
    stem: '课程甲第1题',
    options: { A: '甲1对', B: '甲1错' },
    total: 3,
  });
  vm.runInContext(YK_SRC, vm.createContext(envMain.sandbox));
  envMain.doc.querySelector('#ca-course-name').value = '课程甲';
  envMain.doc.querySelector('#ca-course-text').value = '示例课程甲全称';
  envMain.doc.querySelector('#ca-save-course').click();
  await envMain.doc.querySelector('#ca-bank-file').onchange({ target: { files: [{ name: 'bankA.json', text: async () => JSON.stringify(bankA) }] } });

  // 正常主作业页应显示已核对课程，且勾选固定顺序后可只填当前题（不提交）
  assert.match(envMain.doc.querySelector('#ca-course-state').textContent, /^已核对课程：课程甲$/);
  assert.equal(envMain.doc.querySelector('#ca-fixed-order-enable').disabled, false);
  envMain.doc.querySelector('#ca-fixed-order-enable').checked = true;
  envMain.doc.querySelector('#ca-fixed-order-enable').onchange();
  assert.equal(envMain.doc.querySelector('#ca-single').disabled, false);
  const mainClicksBefore = envMain.clicked.length;
  envMain.doc.querySelector('#ca-single').click();
  await envMain.advance(300);
  assert.equal(domMain.labelMap.A.input.checked, true, '正常主作业页应允许已核对课程按固定顺序只填当前题');
  assert.equal(envMain.clicked.slice(mainClicksBefore).includes(domMain.submitBtn), false, '只填当前题不应提交');

  // 2) 同域直接顶层打开 /v2/web/iframe-exercise/（实际是课程 B，同题数 3 题，无课程名/章节标题）
  const courseAId = Object.keys(JSON.parse(ls['oss-yuketang-courses-v2']))[0];
  const envDirect = createSandbox({ url: 'https://demo.yuketang.cn/v2/web/iframe-exercise/88888', localStore: ls });
  const domDirect = buildYuketangQuestionDom(envDirect, {
    courseTitle: '', // 题目内页无课程名
    chapterTitle: '', // 题目内页无章节标题
    number: 1,
    kindLabel: '单选题',
    stem: '课程乙完全不同的第1题',
    options: { A: '乙选项A', B: '乙选项B' },
    total: 3, // 与课程甲第1章同题数！
  });
  vm.runInContext(YK_SRC, vm.createContext(envDirect.sandbox));

  // 手动选择课程甲并手动选择第 1 章
  envDirect.doc.querySelector('#ca-course').value = courseAId;
  envDirect.doc.querySelector('#ca-course').onchange();
  envDirect.doc.querySelector('#ca-chapter').value = '1';

  // 面板绝不可把未核验课程显示成“已核对课程”
  const stateText = envDirect.doc.querySelector('#ca-course-state').textContent;
  assert.doesNotMatch(stateText, /已核对课程/);
  assert.match(stateText, /未核验/);
  assert.match(stateText, /从课程作业主入口进入/);

  // 固定顺序复选框、固定填写/提交按钮及严格匹配填写按钮全部禁用
  assert.equal(envDirect.doc.querySelector('#ca-fixed-order-enable').disabled, true);
  assert.equal(envDirect.doc.querySelector('#ca-single').disabled, true);
  assert.equal(envDirect.doc.querySelector('#ca-start').disabled, true);
  assert.equal(envDirect.doc.querySelector('#ca-bank-fill').disabled, true);

  // 即便脚本或调用方强行勾选并直接触发点击，也必须拒绝，做到零选项点击、零提交
  const beforeDirectClicks = envDirect.clicked.length;
  envDirect.doc.querySelector('#ca-fixed-order-enable').checked = true;
  envDirect.doc.querySelector('#ca-single').click();
  await envDirect.advance(200);
  assert.match(envDirect.doc.querySelector('#ca-status').textContent, /从课程作业主入口进入/);
  envDirect.doc.querySelector('#ca-start').click();
  await envDirect.advance(200);
  assert.match(envDirect.doc.querySelector('#ca-status').textContent, /从课程作业主入口进入/);
  envDirect.doc.querySelector('#ca-bank-fill').click();
  await envDirect.advance(200);
  assert.match(envDirect.doc.querySelector('#ca-match-result').textContent, /从课程作业主入口进入/);

  const directClicks = envDirect.clicked.slice(beforeDirectClicks);
  assert.equal(domDirect.labelMap.A.input.checked, false, '直接内页严禁勾选选项 A');
  assert.equal(domDirect.labelMap.B.input.checked, false, '直接内页严禁勾选选项 B');
  assert.equal(directClicks.includes(domDirect.labelMap.A.label), false);
  assert.equal(directClicks.includes(domDirect.labelMap.B.label), false);
  assert.equal(directClicks.includes(domDirect.submitBtn), false, '直接内页严禁点击提交');
  assert.equal(directClicks.includes(domDirect.nextBtn), false, '直接内页严禁点击下一题');

  // 3) 直接题目内页若题干与所选课程题库吻合：只读试匹配仍可用，且严格零写入零提交
  const envDirectRead = createSandbox({ url: 'https://demo.yuketang.cn/v2/web/iframe-exercise/88889', localStore: ls });
  const domDirectRead = buildYuketangQuestionDom(envDirectRead, {
    courseTitle: '',
    chapterTitle: '',
    number: 1,
    kindLabel: '单选题',
    stem: '课程甲第1题',
    options: { A: '甲1错', B: '甲1对' },
    total: 3,
  });
  vm.runInContext(YK_SRC, vm.createContext(envDirectRead.sandbox));
  envDirectRead.doc.querySelector('#ca-course').value = courseAId;
  envDirectRead.doc.querySelector('#ca-course').onchange();
  envDirectRead.doc.querySelector('#ca-match').click();
  const previewMsg = envDirectRead.doc.querySelector('#ca-match-result').textContent;
  assert.match(previewMsg, /应对应：B/, '直接内页应保留只读试匹配');
  assert.match(previewMsg, /课程身份未核验/);
  assert.equal(domDirectRead.labelMap.B.input.checked, false, '只读试匹配不勾选');

  // 直接内页即使题干命中题库，严格匹配写入入口也因无可信课程身份而拒绝写入
  envDirectRead.doc.querySelector('#ca-bank-fill').click();
  await envDirectRead.advance(200);
  assert.equal(domDirectRead.labelMap.B.input.checked, false, '直接内页无课程核验时拒绝写入');
  assert.match(envDirectRead.doc.querySelector('#ca-match-result').textContent, /无法可靠核对课程身份/);
});

await test('安全渲染：课程名称与核对文本含 HTML 特殊字符时以纯文本显示，无 DOM 注入', () => {
  const ls = {};
  const specialName = '<b>课程<A>&"1"</b>';
  const specialText = '<img src=x onerror=alert(1)>核对&"文本"';

  const envYk = createSandbox({ url: 'https://demo.yuketang.cn/v2/web/studentCards/1', localStore: ls });
  vm.runInContext(YK_SRC, vm.createContext(envYk.sandbox));
  envYk.doc.querySelector('#ca-course-name').value = specialName;
  envYk.doc.querySelector('#ca-course-text').value = specialText;
  envYk.doc.querySelector('#ca-save-course').click();

  const select = envYk.doc.querySelector('#ca-course');
  assert.equal(select.children.length, 2);
  assert.equal(select.querySelectorAll('b, img, script').length, 0, '课程下拉框不应解析注入 HTML 标签');
  const savedOpt = select.children[1];
  assert.equal(savedOpt.tagName, 'OPTION');
  assert.equal(savedOpt.textContent, `${specialName}（${specialText}）`);

  // 智慧树关联下拉框同样纯文本渲染
  const zhsLs = {
    'oss-zhihuishu-courses-v2': JSON.stringify({
      'p-xss': { profileId: 'p-xss', name: '<script>x</script>&"课程"', recruitAndCourseId: 'rc1', courseId: null, recruitId: null },
    }),
  };
  const envZhs = createSandbox({ url: 'https://fusioncourseh5.zhihuishu.com/exam/111/222/333', localStore: zhsLs });
  vm.runInContext(ZHS_SRC, vm.createContext(envZhs.sandbox));
  const linkSelect = envZhs.doc.querySelector('#local-mastery-helper [data-course-field="linkTarget"]');
  assert.equal(linkSelect.children.length, 1);
  assert.equal(linkSelect.querySelectorAll('script').length, 0);
  assert.equal(linkSelect.children[0].textContent, '<script>x</script>&"课程"');
});

// =========================================================================
// 4. 智慧树：两门课程隔离 + 显式绑定列表/答题路径不猜 ID + 乱序与冲突回归
// =========================================================================
await test('智慧树：两门课程隔离、不猜不同页面 ID、乱序匹配与冲突暂停', async () => {
  const origin = 'https://fusioncourseh5.zhihuishu.com';
  const ls = {};
  const ss = {};

  // 不支持路由不挂载面板
  const envUnsupported = createSandbox({ url: origin + '/exam/only-one-segment', localStore: ls, sessionStore: ss });
  vm.runInContext(ZHS_SRC, vm.createContext(envUnsupported.sandbox));
  assert.equal(envUnsupported.doc.querySelector('#local-mastery-helper'), null, '未支持路由不应挂载面板');

  // 列表页创建课程 A（recruitAndCourseId=rcA），导入旧格式数组题库
  const envListA = createSandbox({ url: origin + '/mastery/index?recruitAndCourseId=rcA', localStore: ls, sessionStore: ss });
  envListA.doc.body.append(envListA.makeEl('div', { text: '遗漏点个数 5' }));
  vm.runInContext(ZHS_SRC, vm.createContext(envListA.sandbox));
  const panelA = envListA.doc.querySelector('#local-mastery-helper');
  panelA.querySelector('[data-course-field="name"]').value = '智慧树课程A';
  panelA.querySelector('[data-course-action="create"]').click();

  const legacyBankA = [
    { number: 1, type: '单选', question: '课程A测试题', options: { A: '正确项A', B: '错误项A' }, answers: ['正确项A'] },
    { number: 2, type: '单选', question: '课程A冲突题', options: { A: '甲', B: '乙' }, answers: ['甲'] },
    { number: 3, type: '单选', question: '课程A冲突题', options: { A: '甲', B: '乙' }, answers: ['乙'] },
  ];
  await panelA.querySelector('input[type="file"]').onchange({ target: { files: [{ name: 'legacyA.json', text: async () => JSON.stringify(legacyBankA) }] } });

  // 尚未关联答题/结果路径时，不得猜 ID 启动连续模式
  panelA.querySelector('[data-action="batch"]').click();
  assert.match(panelA.querySelector('[role="status"]').textContent, /不猜测不同页面 ID/);

  // 进入课程 A 答题页（/exam/1001/2001/99）：此时未关联，显式点击关联到「智慧树课程A」
  const envExamA = createSandbox({ url: origin + '/exam/1001/2001/99', localStore: ls, sessionStore: ss });
  buildZhsQuestionDom(envExamA, { stem: '课程A测试题', options: { A: '错误项A', B: '正确项A' } });
  vm.runInContext(ZHS_SRC, vm.createContext(envExamA.sandbox));
  const pExamA = envExamA.doc.querySelector('#local-mastery-helper');
  // 关联前试匹配按钮应禁用（不自动套用）
  assert.equal(pExamA.querySelector('[data-action="preview"]').disabled, true);
  // 显式关联
  pExamA.querySelector('[data-course-action="link"]').click();
  assert.equal(pExamA.querySelector('[data-action="preview"]').disabled, false);
  // 乱序试匹配成功
  pExamA.querySelector('[data-action="preview"]').click();
  assert.match(pExamA.querySelector('[role="status"]').textContent, /正确项A/);

  // 冲突题暂停
  const envConflictA = createSandbox({ url: origin + '/exam/1001/2001/100', localStore: ls, sessionStore: ss });
  buildZhsQuestionDom(envConflictA, { stem: '课程A冲突题', options: { A: '甲', B: '乙' } });
  vm.runInContext(ZHS_SRC, vm.createContext(envConflictA.sandbox));
  const pConf = envConflictA.doc.querySelector('#local-mastery-helper');
  pConf.querySelector('[data-action="preview"]').click();
  assert.match(pConf.querySelector('[role="status"]').textContent, /冲突记录/);

  // 进入另一门课程 B 答题页（/exam/9999/8888/1）：完全隔离，不加载课程 A 题库
  const envExamB = createSandbox({ url: origin + '/exam/9999/8888/1', localStore: ls, sessionStore: ss });
  buildZhsQuestionDom(envExamB, { stem: '课程A测试题', options: { A: '正确项A', B: '错误项A' } });
  vm.runInContext(ZHS_SRC, vm.createContext(envExamB.sandbox));
  const pExamB = envExamB.doc.querySelector('#local-mastery-helper');
  assert.equal(pExamB.querySelector('[data-action="preview"]').disabled, true, '课程B绝不可套用课程A题库');
});

// =========================================================================
// 5. 智慧树返回卡点修复：瞬时 0 恢复、真实 0 复核结束、URL query/hash 变化恢复、超时明确报错
// =========================================================================
await test('智慧树修复1：列表首帧瞬时“遗漏点个数 0”不直接结束，数据就绪后自动恢复；真实 0 连续复核 3 次结束', async () => {
  const origin = 'https://fusioncourseh5.zhihuishu.com';
  const T0 = 1700000000000;
  const profileId = 'zhs-test-a';
  const listUrl = origin + '/mastery/index?recruitAndCourseId=rcA';
  const ls = {
    'oss-zhihuishu-courses-v2': JSON.stringify({
      [profileId]: { profileId, name: '课程A', recruitAndCourseId: 'rcA', listPathname: '/mastery/index', courseId: '1001', recruitId: '2001' },
    }),
    ['oss-zhihuishu-bank-v2::' + profileId]: JSON.stringify({
      schemaVersion: 2, title: '题库A', questions: [{ type: 'single', question: '示例', options: { A: '对项', B: '错项' }, answers: ['对项'] }],
    }),
  };

  // 5a: 首帧瞬时 0 -> 500ms 复核(1/3)未清状态 -> 800ms 接口返回 29 + 灰块 -> 自动打开灰块！
  const ss1 = {
    ['oss-zhihuishu-batch-v2::' + profileId]: JSON.stringify({
      profileId, origin, listUrl, phase: 'return', seen: [], scanMisses: 0, zeroStreak: 0, nextScanAt: 0, returnStartedAt: T0, openedAt: T0, deadline: T0 + 180000,
    }),
  };
  const env1 = createSandbox({ url: listUrl, localStore: ls, sessionStore: ss1, now: T0 });
  const hdr = env1.makeEl('div');
  const label = env1.makeEl('span', { text: '遗漏点个数' });
  const num = env1.makeEl('span', { text: '0' });
  hdr.append(label, num);
  env1.doc.body.append(hdr);
  vm.runInContext(ZHS_SRC, vm.createContext(env1.sandbox));

  await env1.advance(500);
  const stAfter500 = JSON.parse(ss1['oss-zhihuishu-batch-v2::' + profileId]);
  assert.equal(stAfter500.zeroStreak, 1, '首次读到 0 不应直接清除状态，应进入复核 1/3');
  assert.match(env1.doc.querySelector('#local-mastery-helper [role="status"]').textContent, /复核/);

  // 接口加载完成：更新为 29 并出现灰块
  num.textContent = '29';
  env1.doc.body.append(env1.makeEl('div', {
    text: '待处理知识点块',
    rect: { left: 450, top: 220, width: 100, height: 100, right: 550, bottom: 320 },
    computedStyle: { visibility: 'visible', backgroundColor: 'rgb(200, 200, 200)' },
  }));
  await env1.advance(1000);
  const stRecovered = JSON.parse(ss1['oss-zhihuishu-batch-v2::' + profileId]);
  assert.equal(stRecovered.phase, 'opening', '接口返回灰块后应自动恢复并进入 opening');
  assert.equal(stRecovered.tileName, '待处理知识点块');

  // 5b: 真实 0 个遗漏点 -> 连续 3 次复核后正常结束
  const ss2 = {
    ['oss-zhihuishu-batch-v2::' + profileId]: JSON.stringify({
      profileId, origin, listUrl, phase: 'return', seen: [], scanMisses: 0, zeroStreak: 0, nextScanAt: 0, returnStartedAt: T0, openedAt: T0, deadline: T0 + 180000,
    }),
  };
  const env2 = createSandbox({ url: listUrl, localStore: ls, sessionStore: ss2, now: T0 });
  const hdr2 = env2.makeEl('div');
  hdr2.append(env2.makeEl('span', { text: '遗漏点个数' }), env2.makeEl('span', { text: '0' }));
  env2.doc.body.append(hdr2);
  vm.runInContext(ZHS_SRC, vm.createContext(env2.sandbox));
  await env2.advance(3000);
  assert.equal(ss2['oss-zhihuishu-batch-v2::' + profileId], undefined, '连续 3 次复核仍为 0 应正常清除状态');
  assert.match(env2.doc.querySelector('#local-mastery-helper [role="status"]').textContent, /连续复核仍显示 0 个遗漏点/);
});

await test('智慧树修复2：同课程列表 URL 无关 query/hash 变化自动恢复；列表长期未就绪 20s 明确报错而非 180s 静默卡死', async () => {
  const origin = 'https://fusioncourseh5.zhihuishu.com';
  const T0 = 1700000000000;
  const profileId = 'zhs-test-b';
  const origListUrl = origin + '/mastery/index?recruitAndCourseId=rcB';
  const driftedListUrl = origin + '/mastery/index?tab=all&recruitAndCourseId=rcB&t=12345#section1';
  const ls = {
    'oss-zhihuishu-courses-v2': JSON.stringify({
      [profileId]: { profileId, name: '课程B', recruitAndCourseId: 'rcB', listPathname: '/mastery/index', courseId: '1002', recruitId: '2002' },
    }),
    ['oss-zhihuishu-bank-v2::' + profileId]: JSON.stringify({
      schemaVersion: 2, title: '题库B', questions: [{ type: 'single', question: '示例B', options: { A: '对', B: '错' }, answers: ['对'] }],
    }),
  };

  // 2a: query/hash 漂移自动恢复
  const ss1 = {
    ['oss-zhihuishu-batch-v2::' + profileId]: JSON.stringify({
      profileId, origin, listUrl: origListUrl, phase: 'return', seen: [], scanMisses: 0, zeroStreak: 0, nextScanAt: 0, returnStartedAt: T0, openedAt: T0, deadline: T0 + 180000,
    }),
  };
  const env1 = createSandbox({ url: driftedListUrl, localStore: ls, sessionStore: ss1, now: T0 });
  const hdr = env1.makeEl('div');
  hdr.append(env1.makeEl('span', { text: '遗漏点个数' }), env1.makeEl('span', { text: '12' }));
  env1.doc.body.append(hdr, env1.makeEl('div', {
    text: '路径漂移后可识别灰块',
    rect: { left: 450, top: 220, width: 100, height: 100, right: 550, bottom: 320 },
    computedStyle: { visibility: 'visible', backgroundColor: 'rgb(205, 205, 205)' },
  }));
  vm.runInContext(ZHS_SRC, vm.createContext(env1.sandbox));
  await env1.advance(600);
  const st1 = JSON.parse(ss1['oss-zhihuishu-batch-v2::' + profileId]);
  assert.equal(st1.listUrl, driftedListUrl, '应自动同步同课程列表的新 query/hash URL');
  assert.equal(st1.phase, 'opening', '应立即恢复扫描并打开灰块');

  // 2b: 列表长期缺少“遗漏点”文本 -> 20s 明确超时报错，不静默卡死 180s
  const ss2 = {
    ['oss-zhihuishu-batch-v2::' + profileId]: JSON.stringify({
      profileId, origin, listUrl: origListUrl, phase: 'return', seen: [], scanMisses: 0, zeroStreak: 0, nextScanAt: 0, returnStartedAt: T0, openedAt: T0, deadline: T0 + 180000,
    }),
  };
  const env2 = createSandbox({ url: origListUrl, localStore: ls, sessionStore: ss2, now: T0 });
  env2.doc.body.append(env2.makeEl('div', { text: '骨架加载中...' }));
  vm.runInContext(ZHS_SRC, vm.createContext(env2.sandbox));
  await env2.advance(21000);
  assert.equal(ss2['oss-zhihuishu-batch-v2::' + profileId], undefined, '超过 20s 未就绪应主动清理状态');
  assert.match(env2.doc.querySelector('#local-mastery-helper [role="status"]').textContent, /等待掌握度列表就绪超时/);
});

// =========================================================================
// 6. 本地构建脚本端到端测试（使用系统临时目录，不在 release/ 残留文件）
// =========================================================================
await test('本地构建：build-with-bank.mjs 支持通用 JSON 注入并保持语法与课程隔离', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'course-helper-test-'));
  try {
    const outYk = path.join(tmpDir, 'yk.user.js');
    const outZhs = path.join(tmpDir, 'zhs.user.js');
    buildPlatformScript({
      platform: 'yuketang',
      inputPath: path.join(ROOT, 'yuketang', 'bank.example.json'),
      outPath: outYk,
      courseBinding: null, // 未预绑定课程：不应全站自动套用
    });
    buildPlatformScript({
      platform: 'zhihuishu',
      inputPath: path.join(ROOT, 'zhihuishu', 'bank.example.json'),
      outPath: outZhs,
      courseBinding: { profileId: 'z-demo', name: '预绑定示例课', recruitAndCourseId: 'rcDemo', courseId: '10', recruitId: '20' },
    });
    execFileSync(process.execPath, ['--check', outYk]);
    execFileSync(process.execPath, ['--check', outZhs]);

    // 未预绑定课程的雨课堂构建产物不会全站自动套用
    const envYk = createSandbox({ url: 'https://demo.yuketang.cn/v2/web/studentCards/1' });
    vm.runInContext(fs.readFileSync(outYk, 'utf8'), vm.createContext(envYk.sandbox));
    assert.equal(envYk.doc.querySelector('#ca-course').value, '', '未预绑定课程的内置题库不可自动套用');
    assert.equal(envYk.doc.querySelector('#ca-bind-embedded').style.display, '', '应提供显式绑定构建内置题库按钮');

    // 预绑定课程的智慧树构建产物仅对匹配课程生效
    const envZhs = createSandbox({ url: 'https://fusioncourseh5.zhihuishu.com/exam/10/20/1' });
    buildZhsQuestionDom(envZhs, { stem: '示例课程：下列哪一项用于演示智慧树单选题匹配？', options: { A: '虚构选项乙', B: '虚构选项甲', C: '虚构选项丙' } });
    vm.runInContext(fs.readFileSync(outZhs, 'utf8'), vm.createContext(envZhs.sandbox));
    envZhs.doc.querySelector('#local-mastery-helper [data-action="preview"]').click();
    assert.match(envZhs.doc.querySelector('#local-mastery-helper [role="status"]').textContent, /虚构选项甲/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// =========================================================================
// 7. 智慧树补充回归：180s 过期明确提示、结果页 20s 超时、两课运行状态隔离、安全核验暂停
// =========================================================================
await test('智慧树补充回归：180s 过期明确提示、结果页 20s 超时、两课运行状态隔离与安全核验暂停', async () => {
  const origin = 'https://fusioncourseh5.zhihuishu.com';
  const T0 = 1700000000000;
  const ls = {
    'oss-zhihuishu-courses-v2': JSON.stringify({
      pA: { profileId: 'pA', name: '课程A', recruitAndCourseId: 'rcA', listPathname: '/mastery/index', courseId: '101', recruitId: '201' },
      pB: { profileId: 'pB', name: '课程B', recruitAndCourseId: 'rcB', listPathname: '/mastery/index', courseId: '102', recruitId: '202' },
    }),
    'oss-zhihuishu-bank-v2::pA': JSON.stringify({ schemaVersion: 2, title: 'A', questions: [{ type: 'single', question: 'Q', options: { A: 'a', B: 'b' }, answers: ['a'] }] }),
    'oss-zhihuishu-bank-v2::pB': JSON.stringify({ schemaVersion: 2, title: 'B', questions: [{ type: 'single', question: 'Q2', options: { A: 'c', B: 'd' }, answers: ['c'] }] }),
  };

  // 7a: 180s 过期明确提示并清理存储（非静默）
  const ssExp = {
    'oss-zhihuishu-batch-v2::pA': JSON.stringify({
      profileId: 'pA', origin, listUrl: origin + '/mastery/index?recruitAndCourseId=rcA',
      phase: 'return', seen: [], scanMisses: 0, zeroStreak: 0, returnStartedAt: T0, openedAt: T0, deadline: T0 + 180000,
    }),
  };
  const envExp = createSandbox({ url: origin + '/mastery/index?recruitAndCourseId=rcA', localStore: ls, sessionStore: ssExp, now: T0 + 181000 });
  vm.runInContext(ZHS_SRC, vm.createContext(envExp.sandbox));
  await envExp.advance(500);
  assert.equal(ssExp['oss-zhihuishu-batch-v2::pA'], undefined, '过期状态应被清理');
  assert.match(envExp.doc.querySelector('#local-mastery-helper [role="status"]').textContent, /180 秒有效期/);

  // 7b: 课程 A 有活跃 batch，但浏览器位于课程 B 页面 -> 课程 B 绝不消费课程 A 的 batch
  const ssIso = {
    'oss-zhihuishu-batch-v2::pA': JSON.stringify({
      profileId: 'pA', origin, listUrl: origin + '/mastery/index?recruitAndCourseId=rcA',
      phase: 'return', seen: [], scanMisses: 0, zeroStreak: 0, returnStartedAt: T0, openedAt: T0, deadline: T0 + 180000,
    }),
  };
  const envIso = createSandbox({ url: origin + '/mastery/index?recruitAndCourseId=rcB', localStore: ls, sessionStore: ssIso, now: T0 });
  const hdrB = envIso.makeEl('div');
  hdrB.append(envIso.makeEl('span', { text: '遗漏点个数' }), envIso.makeEl('span', { text: '3' }));
  envIso.doc.body.append(hdrB, envIso.makeEl('div', {
    text: '课程B灰块项',
    rect: { left: 450, top: 220, width: 100, height: 100, right: 550, bottom: 320 },
    computedStyle: { visibility: 'visible', backgroundColor: 'rgb(200, 200, 200)' },
  }));
  vm.runInContext(ZHS_SRC, vm.createContext(envIso.sandbox));
  await envIso.advance(1500);
  assert.equal(envIso.clicked.length, 0, '课程 B 页面不应被课程 A 的连续状态驱动点击');
  assert.ok(ssIso['oss-zhihuishu-batch-v2::pA'], '课程 A 状态应保持独立不受课程 B 页面破坏');

  // 7c: 结果页 20s 未出现关键文案 -> 明确超时报错
  const ssRes = {
    'oss-zhihuishu-batch-v2::pA': JSON.stringify({
      profileId: 'pA', origin, listUrl: origin + '/mastery/index?recruitAndCourseId=rcA',
      phase: 'result', seen: [], openedAt: T0, deadline: T0 + 180000,
    }),
  };
  const envRes = createSandbox({ url: origin + '/point/101/201/88', localStore: ls, sessionStore: ssRes, now: T0 });
  envRes.doc.body.append(envRes.makeEl('div', { text: '结果加载中...' }));
  vm.runInContext(ZHS_SRC, vm.createContext(envRes.sandbox));
  await envRes.advance(21500);
  assert.equal(ssRes['oss-zhihuishu-batch-v2::pA'], undefined);
  assert.match(envRes.doc.querySelector('#local-mastery-helper [role="status"]').textContent, /等待结果页关键信息超时/);

  // 7d: 安全核验文本出现 -> 立即暂停
  const ssVer = {
    'oss-zhihuishu-batch-v2::pA': JSON.stringify({
      profileId: 'pA', origin, listUrl: origin + '/mastery/index?recruitAndCourseId=rcA',
      phase: 'return', seen: [], returnStartedAt: T0, openedAt: T0, deadline: T0 + 180000,
    }),
  };
  const envVer = createSandbox({ url: origin + '/mastery/index?recruitAndCourseId=rcA', localStore: ls, sessionStore: ssVer, now: T0 });
  envVer.doc.body.append(envVer.makeEl('div', { text: '请完成安全核验' }));
  vm.runInContext(ZHS_SRC, vm.createContext(envVer.sandbox));
  await envVer.advance(500);
  assert.equal(ssVer['oss-zhihuishu-batch-v2::pA'], undefined);
  assert.match(envVer.doc.querySelector('#local-mastery-helper [role="status"]').textContent, /人工核验/);
});

const failed = results.filter(r => !r.ok);
console.log(`\n测试汇总：通过 ${results.length - failed.length} / ${results.length}`);
if (failed.length) process.exit(1);
