// ==UserScript==
// @name         课程助手 · 雨课堂章节与题库助手
// @namespace    oss.course-helper.yuketang
// @version      1.1.0
// @description  按课程隔离管理本地题库：支持只读试匹配、严格匹配单题填写（不提交，支持选项乱序）及显式启用的固定顺序章节模式（不含第三方题库）。
// @match        https://*.yuketang.cn/*
// @grant        none
// @run-at       document-idle
// ==/UserScript==

(() => {
  'use strict';
  if (window.top !== window.self || document.getElementById('local-chapter-helper')) return;

  // 不含第三方题库；可通过 scripts/build-with-bank.mjs 本地构建注入，或在面板按课程导入本地 JSON。
  // 为防止串课，未预绑定课程的构建题库也不会全站自动套用，须显式绑定到当前课程配置。
  const SCHEMA_VERSION = 2;
  const COURSES_KEY = 'oss-yuketang-courses-v2';
  const BANK_KEY_PREFIX = 'oss-yuketang-bank-v2::';
  const EMBEDDED_BANK = /* __YUKETANG_EMBEDDED_BANK__ */ null;
  const EMBEDDED_COURSE = /* __YUKETANG_EMBEDDED_COURSE__ */ null;

  const normalize = value => String(value ?? '').normalize('NFKC')
    .replace(/[\s\p{P}]/gu, '').toLowerCase();
  function booleanKey(value) {
    const key = normalize(value);
    if (['对', '正确', '是', 'true', 't', '√'].includes(key)) return 'true';
    if (['错', '错误', '否', 'false', 'f', '×'].includes(key)) return 'false';
    return '';
  }
  function normalizeType(raw) {
    const v = String(raw ?? '').trim().toLowerCase();
    if (['单选', '单选题', 'single'].includes(v)) return 'single';
    if (['多选', '多选题', 'multiple'].includes(v)) return 'multiple';
    if (['判断', '判断题', 'judgement', 'judgment'].includes(v)) return 'judgement';
    return null;
  }
  const optionKey = (type, value) => type === 'judgement' ? (booleanKey(value) || normalize(value)) : normalize(value);
  const fingerprint = (type, stem, optionValues) => JSON.stringify([
    type, normalize(stem), optionValues.map(v => optionKey(type, v)).sort(),
  ]);

  function normalizeBankPayload(raw, fallbackTitle = '本地题库') {
    if (!raw || typeof raw !== 'object') throw Error('题库 JSON 格式不正确');
    let title = fallbackTitle;
    let rawQuestions = [];
    let rawChapterAnswers = {};

    if (raw.schemaVersion === SCHEMA_VERSION) {
      if (!Array.isArray(raw.questions)) throw Error('通用题库（schemaVersion=2）缺少 questions 数组');
      title = String(raw.title || fallbackTitle);
      rawQuestions = raw.questions;
      if (raw.chapterAnswers && typeof raw.chapterAnswers === 'object') rawChapterAnswers = raw.chapterAnswers;
    } else if (Array.isArray(raw)) {
      rawQuestions = raw;
    } else {
      if (raw.answers && typeof raw.answers === 'object') rawChapterAnswers = raw.answers;
      if (Array.isArray(raw.questionBank)) rawQuestions = raw.questionBank;
      else if (Array.isArray(raw.questions)) rawQuestions = raw.questions;
      if (raw.title) title = String(raw.title);
    }

    const questions = rawQuestions.map((row, idx) => {
      if (!row || typeof row !== 'object') throw Error(`第 ${idx + 1} 条题目不是对象`);
      const type = normalizeType(row.type);
      if (!type) throw Error(`第 ${idx + 1} 条题目题型无效：${row.type}`);
      const question = String(row.question ?? '').trim();
      if (!question) throw Error(`第 ${idx + 1} 条题目题干为空`);
      let options = row.options && typeof row.options === 'object' ? { ...row.options } : {};
      if (type === 'judgement' && Object.keys(options).length === 0) options = { A: '对', B: '错' };
      if (type !== 'judgement' && Object.keys(options).length < 2) throw Error(`第 ${idx + 1} 条选择题缺少足够选项`);

      let answers = [];
      if (Array.isArray(row.answers) && row.answers.length) {
        answers = row.answers.map(v => String(v).trim()).filter(Boolean);
      } else if (Array.isArray(row.answerTexts) && row.answerTexts.length) {
        answers = row.answerTexts.map(v => String(v).trim()).filter(Boolean);
      } else if (type === 'judgement' && typeof row.answerBoolean === 'boolean') {
        answers = [row.answerBoolean ? '对' : '错'];
      }
      if (!answers.length) throw Error(`第 ${idx + 1} 条题目缺少答案文字`);

      const rec = { type, question, options, answers };
      if (Number.isInteger(row.chapter) && row.chapter > 0) rec.chapter = row.chapter;
      if (Number.isInteger(row.number) && row.number > 0) rec.number = row.number;
      if (Array.isArray(row.answerLetters) && row.answerLetters.length) {
        rec.answerLetters = row.answerLetters.map(l => String(l).trim().toUpperCase());
      }
      if (type === 'judgement') {
        const bKey = typeof row.answerBoolean === 'boolean'
          ? (row.answerBoolean ? 'true' : 'false')
          : booleanKey(answers[0]);
        if (!bKey) throw Error(`第 ${idx + 1} 条判断题答案无效`);
        rec.answerBoolean = bKey === 'true';
      }
      return rec;
    });

    const chapterAnswers = {};
    for (const [k, v] of Object.entries(rawChapterAnswers)) {
      const list = Array.isArray(v)
        ? v.map(x => String(x).trim()).filter(Boolean)
        : String(v ?? '').trim().split(/\s+/).filter(Boolean);
      if (list.length) chapterAnswers[String(k)] = list;
    }

    // 若未显式提供 chapterAnswers，仅在某章题号 1..N 连续且每题均可确定字母/判断值时推导固定顺序表
    if (!Object.keys(chapterAnswers).length && questions.length) {
      const byChapter = new Map();
      for (const row of questions) {
        if (!row.chapter || !row.number) continue;
        if (!byChapter.has(row.chapter)) byChapter.set(row.chapter, []);
        byChapter.get(row.chapter).push(row);
      }
      for (const [chapter, rows] of byChapter.entries()) {
        rows.sort((a, b) => a.number - b.number);
        if (!rows.every((r, i) => r.number === i + 1)) continue;
        const derived = rows.map(r => {
          if (r.type === 'judgement') return r.answerBoolean ? 'T' : 'F';
          if (Array.isArray(r.answerLetters) && r.answerLetters.length) return r.answerLetters.join('');
          const letters = r.answers.map(ans => {
            const hits = Object.entries(r.options).filter(([, val]) => normalize(val) === normalize(ans));
            return hits.length === 1 ? hits[0][0] : '';
          });
          return letters.every(Boolean) ? letters.join('') : '';
        });
        if (derived.every(Boolean)) chapterAnswers[String(chapter)] = derived;
      }
    }

    if (!questions.length && !Object.keys(chapterAnswers).length) {
      throw Error('题库 JSON 为空：未解析到有效题目或章节答案');
    }
    return { schemaVersion: SCHEMA_VERSION, title, questions, chapterAnswers };
  }

  function loadCourses() {
    try {
      const raw = JSON.parse(localStorage.getItem(COURSES_KEY) || '{}');
      return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    } catch { return {}; }
  }
  function saveCourses(courses) {
    try { localStorage.setItem(COURSES_KEY, JSON.stringify(courses)); } catch { /* ignore */ }
  }
  function loadCourseBank(courseId) {
    if (!courseId) return null;
    try {
      const raw = localStorage.getItem(BANK_KEY_PREFIX + courseId);
      if (!raw) return null;
      return normalizeBankPayload(JSON.parse(raw));
    } catch { return null; }
  }
  function saveCourseBank(courseId, bank) {
    try { localStorage.setItem(BANK_KEY_PREFIX + courseId, JSON.stringify(bank)); } catch { /* ignore */ }
  }
  function removeCourseBank(courseId) {
    try { localStorage.removeItem(BANK_KEY_PREFIX + courseId); } catch { /* ignore */ }
  }

  // 构建时若显式携带了课程绑定元信息，仅注册该课程配置（仍需页面核对 courseText，不跨课套用）
  const embeddedBankNormalized = EMBEDDED_BANK ? normalizeBankPayload(EMBEDDED_BANK, EMBEDDED_BANK.title || '构建内置题库') : null;
  if (embeddedBankNormalized && EMBEDDED_COURSE && EMBEDDED_COURSE.courseId && EMBEDDED_COURSE.courseText) {
    const existing = loadCourses();
    if (!existing[EMBEDDED_COURSE.courseId]) {
      existing[EMBEDDED_COURSE.courseId] = {
        courseId: String(EMBEDDED_COURSE.courseId),
        name: String(EMBEDDED_COURSE.name || EMBEDDED_COURSE.courseText),
        courseText: String(EMBEDDED_COURSE.courseText),
        host: String(EMBEDDED_COURSE.host || ''),
        updatedAt: Date.now(),
      };
      saveCourses(existing);
    }
    if (!loadCourseBank(EMBEDDED_COURSE.courseId)) {
      saveCourseBank(EMBEDDED_COURSE.courseId, embeddedBankNormalized);
    }
  }

  function createQuestionBankMatcher(records) {
    const byFullKey = new Map();
    const byStem = new Map();
    for (const record of records) {
      const stemKey = normalize(record.question);
      if (!byStem.has(stemKey)) byStem.set(stemKey, []);
      byStem.get(stemKey).push(record);
      const optValues = Object.values(record.options || {});
      const fullKey = fingerprint(record.type, record.question, optValues);
      if (!byFullKey.has(fullKey)) byFullKey.set(fullKey, []);
      byFullKey.get(fullKey).push(record);
    }
    const answerSig = record => JSON.stringify(
      (record.answers || []).map(v => optionKey(record.type, v)).sort()
    );

    function match(query) {
      const stemKey = normalize(query.question);
      if (!stemKey) return { status: 'empty', candidates: [] };
      const queryType = query.type ? normalizeType(query.type) : null;
      const optEntries = Object.entries(query.options || {});
      const hasOptions = optEntries.length > 0;

      if (hasOptions) {
        const normOptKeys = optEntries.map(([, v]) => optionKey(queryType || 'single', v));
        if (normOptKeys.some(k => !k) || new Set(normOptKeys).size !== normOptKeys.length) {
          return { status: 'incomplete_options', candidates: [] };
        }
      }

      let candidates;
      if (hasOptions && queryType) {
        const fullKey = fingerprint(queryType, query.question, optEntries.map(([, v]) => v));
        candidates = byFullKey.get(fullKey) || [];
      } else {
        candidates = byStem.get(stemKey) || [];
        if (queryType) candidates = candidates.filter(r => r.type === queryType);
        if (hasOptions) {
          candidates = candidates.filter(r => {
            const qKey = fingerprint(r.type, query.question, optEntries.map(([, v]) => v));
            const rKey = fingerprint(r.type, r.question, Object.values(r.options || {}));
            return qKey === rKey;
          });
        }
      }

      if (!candidates.length) return { status: 'not_found', candidates: [] };

      const firstSig = answerSig(candidates[0]);
      const firstType = candidates[0].type;
      if (!candidates.every(r => r.type === firstType && answerSig(r) === firstSig)) {
        return { status: 'conflict', candidates };
      }

      const record = candidates[0];
      if (!hasOptions) {
        return candidates.length === 1
          ? { status: 'stem_only', record, targetLetters: null, candidates }
          : { status: 'ambiguous', candidates };
      }

      let targetLetters = null;
      if (record.type === 'judgement') {
        const wantTrue = record.answerBoolean ?? (booleanKey(record.answers[0]) === 'true');
        const matches = optEntries.filter(([, val]) => {
          const bk = booleanKey(val);
          return wantTrue ? bk === 'true' : bk === 'false';
        });
        if (matches.length === 1) targetLetters = [matches[0][0]];
      } else {
        const mapped = record.answers.map(ans =>
          optEntries.filter(([, val]) => optionKey(record.type, val) === optionKey(record.type, ans))
        );
        if (mapped.every(hits => hits.length === 1)) {
          targetLetters = mapped.map(hits => hits[0][0]);
        }
      }

      if (!targetLetters || new Set(targetLetters).size !== targetLetters.length) {
        return { status: 'unmapped', candidates };
      }
      return { status: 'matched', record, targetLetters, candidates };
    }

    return { match, normalize };
  }

  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  const text = el => (el?.textContent || '').replace(/\s+/g, '').trim();

  function visible(el) {
    if (!el || !el.getClientRects().length) return false;
    const view = el.ownerDocument.defaultView;
    for (let node = el; node; node = node.parentElement) {
      const style = view.getComputedStyle(node);
      if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse' || style.opacity === '0' || node.getAttribute('aria-hidden') === 'true') return false;
    }
    return true;
  }
  function inViewport(el) {
    if (!visible(el)) return false;
    const view = el.ownerDocument.defaultView;
    const rect = el.getBoundingClientRect();
    let left = Math.max(0, rect.left), top = Math.max(0, rect.top);
    let right = Math.min(view.innerWidth, rect.right), bottom = Math.min(view.innerHeight, rect.bottom);
    for (let node = el.parentElement; node; node = node.parentElement) {
      const style = view.getComputedStyle(node);
      const bounds = node.getBoundingClientRect();
      if (/hidden|clip|auto|scroll/.test(style.overflowX)) {
        left = Math.max(left, bounds.left); right = Math.min(right, bounds.right);
      }
      if (/hidden|clip|auto|scroll/.test(style.overflowY)) {
        top = Math.max(top, bounds.top); bottom = Math.min(bottom, bounds.bottom);
      }
    }
    return right > left && bottom > top;
  }
  function isSupportedPage() {
    if (location.pathname.startsWith('/v2/web/') || location.pathname.startsWith('/pro/lms/')) return true;
    return Boolean(document.querySelector('#iframeExerciseId, .subject-item, .learning-space-control-unit'));
  }
  function pageBodyTextWithoutPanel() {
    if (!document.body) return '';
    const pieces = [];
    for (const child of document.body.children) {
      if (child.id === 'local-chapter-helper') continue;
      pieces.push(child.textContent || '');
    }
    return pieces.join('\n');
  }
  function currentItems(doc) {
    return [...doc.querySelectorAll('.subject-item')].filter(item => {
      const heading = item.querySelector('.item-type');
      return heading && heading.closest('.subject-item') === item && inViewport(heading);
    });
  }
  function pendingSubmission(doc) {
    const elements = [...doc.querySelectorAll('button, span, div')].filter(el =>
      text(el) === '帮我提交' && inViewport(el));
    if (!elements.length) return null;
    if (!/刚刚答完的习题还没有提交/.test(text(doc.body))) throw Error('发现其他提交弹窗，已暂停，请手动确认');
    const targets = elements.filter(el => ![...el.children].some(child => text(child) === '帮我提交'));
    if (targets.length !== 1) throw Error('无法唯一识别当前题的提交确认按钮');
    const button = targets[0].closest('button, [role="button"]') || targets[0];
    if (button.disabled || button.getAttribute('aria-disabled') === 'true' || button.classList.contains('is-loading') || button.classList.contains('is-disabled')) throw Error('提交按钮正在处理或不可用，请稍后重试');
    return button;
  }
  function chapterFromTitle(title) {
    const m = title.match(/^第([一二三四五六七八九十\d]+)章作业$/);
    if (!m) return null;
    return ({ 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 })[m[1]] || Number(m[1]);
  }
  function chapterTitle() {
    return text(document.querySelector('.learning-space-control-unit .unit-title'));
  }
  function getQuestion() {
    const docs = [document];
    const frame = document.querySelector('#iframeExerciseId');
    if (frame) {
      try { if (frame.contentDocument) docs.unshift(frame.contentDocument); }
      catch { throw Error('无法读取题目内页，请从课程页面重新进入作业'); }
    }
    for (const doc of docs) {
      const items = currentItems(doc);
      if (items.length > 1) throw Error(`仍识别到多个可见题号：${items.map(item => text(item.querySelector('.item-type'))).join('、')}。请核对页面滚动位置`);
      if (items.length !== 1) continue;
      const item = items[0];
      const type = text(item.querySelector('.item-type'));
      const number = Number(type.match(/^(\d+)[.．、]/)?.[1]);
      if (!number) throw Error('没有识别到当前题号');
      const kind = /多选/.test(type) ? 'multiple' : /判断/.test(type) ? 'judgement' : /单选/.test(type) ? 'single' : null;
      if (!kind) throw Error(`不支持的题型：${type}`);
      const labels = [...item.querySelectorAll('label.el-radio, label.el-checkbox')].filter(visible);
      if (!labels.length) throw Error('没有识别到可填写选项');
      const total = Number(doc.body.textContent.match(/\/\s*(\d+)\s*题/)?.[1]) || null;
      return { doc, item, number, kind, labels, total };
    }
    throw Error('没有找到当前可见题号，请将题目区域滚动到题号处并等待加载');
  }
  function inputOf(label) { return label.querySelector('input[type="radio"], input[type="checkbox"]'); }
  function letterOf(label) {
    const value = inputOf(label)?.value?.trim().toUpperCase();
    if (/^[A-Z]$/.test(value || '')) return value;
    return text(label.querySelector('.radioInput, .checkboxInput')).match(/^[A-Z]$/)?.[0] || null;
  }
  function checked(label) {
    return !!inputOf(label)?.checked || label.classList.contains('is-checked') || label.getAttribute('aria-checked') === 'true';
  }
  function extractReadableQuestion(q) {
    const body = q.item.querySelector('.problem-body');
    if (!body) throw Error('没有读取到题干（页面结构不支持），已停止');
    if (q.item.querySelector('.xuetangx-com-encrypted-font')) {
      throw Error('当前题使用了字体加密，直接读出的文字与屏幕显示不同，不能可靠匹配。\n可展开“手动输入可读题干测试”核对题库，不会自动填答。');
    }
    const options = {};
    for (const label of q.labels) {
      const letter = letterOf(label);
      const content = label.querySelector('.radioText, .checkboxText');
      if (!letter || !content || !content.textContent.trim() || letter in options) {
        throw Error('选项读取不完整或存在重复字母，已停止');
      }
      options[letter] = content.innerText || content.textContent;
    }
    if (Object.keys(options).length < 2) throw Error('页面选项数量不足，已停止');
    return { question: body.innerText || body.textContent, type: q.kind, options };
  }
  function desiredLabels(q, answer, judgementMode) {
    if (/^[TF]$/.test(answer)) {
      if (q.kind !== 'judgement') throw Error('答案表为判断题，但页面题型不同，请核对题序');
      let labels;
      if (judgementMode !== 'auto') {
        const letter = judgementMode === 'AB' ? (answer === 'T' ? 'A' : 'B') : (answer === 'T' ? 'B' : 'A');
        labels = q.labels.filter(label => letterOf(label) === letter);
      } else {
        labels = q.labels.filter(label => {
          const value = inputOf(label)?.value?.toLowerCase();
          const content = text(label.querySelector('.radioText, .checkboxText') || label).replace(/^[AB][.．、]?/, '');
          const truth = /^(正确|对|是|true|True|T|√)$/.test(content) || value === 'true';
          const falsity = /^(错误|错|否|false|False|F|×)$/.test(content) || value === 'false';
          return answer === 'T' ? truth && !falsity : falsity && !truth;
        });
      }
      if (labels.length !== 1) throw Error('无法自动识别判断题。请核对页面上正确/错误对应 A/B，然后在助手中设置判断题映射');
      return labels;
    }
    if (q.kind === 'judgement' || (answer.length > 1 && q.kind !== 'multiple')) throw Error('页面题型与答案表不一致，请核对章节和题序');
    return [...answer].map(letter => {
      const matches = q.labels.filter(label => letterOf(label) === letter);
      if (matches.length !== 1) throw Error(`无法唯一定位选项 ${letter}`);
      return matches[0];
    });
  }

  // 构建悬浮面板
  const panel = document.createElement('div');
  panel.id = 'local-chapter-helper';
  panel.style.cssText = 'position:fixed;right:18px;top:18px;z-index:2147483647;width:315px;max-height:88vh;overflow-y:auto;padding:14px;background:#fff;color:#17233d;border:2px solid #3269ef;border-radius:12px;box-shadow:0 6px 28px #0003;font:13px/1.55 system-ui;text-align:left';
  panel.innerHTML = `<strong style="font-size:15px">雨课堂 · 章节与题库助手 1.1.0</strong>
    <div id="ca-course-box" style="margin:8px 0;padding:8px;background:#f4f7ff;border-radius:8px">
      <div><strong>1. 本地课程配置（防串课隔离）</strong></div>
      <div style="margin-top:4px">当前课程 <select id="ca-course" style="max-width:190px"><option value="">-- 请选择或新建课程 --</option></select></div>
      <div id="ca-course-state" style="font-size:12px;color:#456;margin-top:4px"></div>
      <details id="ca-course-editor" style="margin-top:6px"><summary>新建 / 管理课程配置</summary>
        <div style="margin-top:4px"><input id="ca-course-name" placeholder="课程简称（如：课程A）" style="width:100%;box-sizing:border-box;margin-bottom:4px"></div>
        <div><input id="ca-course-text" placeholder="页面可见课程名（用于核对防串课，必填）" style="width:100%;box-sizing:border-box;margin-bottom:4px"></div>
        <div style="display:flex;gap:6px;flex-wrap:wrap">
          <button id="ca-save-course" type="button">保存课程配置</button>
          <button id="ca-delete-course" type="button">删除所选课程</button>
        </div>
      </details>
      <div style="margin-top:6px;display:flex;gap:6px;flex-wrap:wrap">
        <button id="ca-import-bank" type="button">为当前课程导入题库 JSON</button>
        <button id="ca-bind-embedded" type="button" style="display:none">绑定构建内置题库</button>
        <button id="ca-clear-bank" type="button">清空当前课程题库</button>
      </div>
      <input id="ca-bank-file" type="file" accept=".json,application/json" style="display:none">
      <div id="ca-bank-info" style="font-size:12px;color:#334;margin-top:4px"></div>
    </div>

    <div id="ca-match-box" style="margin:8px 0;padding:8px;background:#f8f9fc;border-radius:8px">
      <div><strong>2. 严格题库匹配（支持乱序，推荐先试匹配）</strong> · <span id="ca-bank-count">0</span> 题</div>
      <div style="margin-top:6px;display:flex;gap:6px;flex-wrap:wrap">
        <button id="ca-match" type="button">试匹配当前题（不作答）</button>
        <button id="ca-bank-fill" type="button">按题库匹配填当前题（不提交）</button>
      </div>
      <details style="margin-top:6px"><summary>手动输入可读题干测试</summary>
        <textarea id="ca-query" rows="4" style="width:100%;box-sizing:border-box" aria-label="题干和选项" placeholder="输入题干；可另起行输入 A. 选项内容、B. 选项内容等"></textarea>
        <button id="ca-manual-match" type="button">只查询当前课程题库</button>
      </details>
      <div id="ca-match-result" style="margin-top:6px;white-space:pre-wrap;overflow-wrap:anywhere" role="status">首次使用请先创建课程、绑定题库，再点“试匹配当前题（不作答）”。</div>
    </div>

    <div id="ca-fixed-box" style="margin:8px 0;padding:8px;border:1px solid #d9e1f2;border-radius:8px">
      <div><strong>3. 固定顺序章节模式（按题号查表，需显式启用）</strong></div>
      <label style="display:block;margin:4px 0;font-size:12px"><input id="ca-fixed-order-enable" type="checkbox"> 仅在课程、章节、题数全部吻合时允许按固定题号填写</label>
      <div style="margin:4px 0">章节 <select id="ca-chapter"><option value="auto">自动识别当前章节</option></select></div>
      <div id="ca-detected" style="font-size:12px;color:#456"></div>
      <div>判断题 <select id="ca-judgement"><option value="auto">自动识别正确 / 错误</option><option value="AB">A 是正确，B 是错误</option><option value="BA">B 是正确，A 是错误</option></select></div>
      <div style="margin:6px 0"><label>每题间隔 <input id="ca-delay" type="number" min="1" max="15" step="0.5" value="3" style="width:50px"> 秒</label></div>
      <div style="display:flex;gap:6px;flex-wrap:wrap">
        <button id="ca-single" type="button" disabled>固定顺序只填当前题</button>
        <button id="ca-start" type="button" disabled>固定顺序连续填写并逐题提交</button>
        <button id="ca-stop" type="button">暂停</button>
      </div>
      <div id="ca-status" style="margin-top:8px;white-space:pre-wrap;overflow-wrap:anywhere" role="status">请先完成课程绑定与试匹配；正式提交仅在手动点击连续提交时触发。</div>
      <div style="margin-top:6px;font-size:11px;color:#666">连续模式会逐题正式提交；网络异常最多重试 3 次（3/6/12 秒）；安全核验自动暂停。</div>
    </div>`;

  const $ = id => panel.querySelector(`#ca-${id}`);
  const status = message => { $('status').textContent = message; };

  let activeCourseId = '';
  let activeBank = null;
  let bankMatcher = createQuestionBankMatcher([]);
  let running = false;
  let generation = 0;

  function detectMatchingCourses() {
    const courses = loadCourses();
    const pageText = pageBodyTextWithoutPanel();
    return Object.values(courses).filter(c => {
      if (c.host && c.host !== location.host) return false;
      return Boolean(c.courseText && pageText.includes(c.courseText));
    });
  }

  function getSelectedCourse() {
    if (!activeCourseId) return null;
    const courses = loadCourses();
    return courses[activeCourseId] || null;
  }

  function isDirectExercisePage() {
    return location.pathname.startsWith('/v2/web/iframe-exercise/');
  }

  function coursePageVerification(course) {
    const directExercise = isDirectExercisePage();
    if (!course) return { verified: false, directExercise, reason: '未选择课程' };
    const hostOk = !course.host || course.host === location.host;
    const matched = detectMatchingCourses();
    const textOk = Boolean(course.courseText && pageBodyTextWithoutPanel().includes(course.courseText));
    if (!hostOk) {
      return {
        verified: false,
        directExercise,
        reason: `当前站点（${location.host}）与课程「${course.name}」绑定站点（${course.host}）不一致`,
      };
    }
    if (directExercise) {
      return {
        verified: false,
        directExercise: true,
        reason: '直接打开的题目内页（/v2/web/iframe-exercise/）无法可靠核对课程和章节身份',
      };
    }
    if (!textOk) {
      return {
        verified: false,
        directExercise: false,
        reason: `当前页面未包含课程「${course.name}」的核对文本“${course.courseText}”`,
      };
    }
    if (matched.length > 1) {
      return {
        verified: false,
        directExercise: false,
        reason: `当前页面同时命中多个课程配置（${matched.map(c => c.name).join('、')}），课程身份不明确`,
      };
    }
    return { verified: true, directExercise: false, reason: '' };
  }

  function syncActionButtons() {
    const directExercise = isDirectExercisePage();
    const course = getSelectedCourse();
    const verification = coursePageVerification(course);
    const fixedToggle = $('fixed-order-enable');
    if (directExercise) {
      fixedToggle.checked = false;
      fixedToggle.disabled = true;
    } else {
      fixedToggle.disabled = running;
    }
    const fixedEnabled = !directExercise && verification.verified && Boolean(fixedToggle.checked) && !running;
    $('single').disabled = !fixedEnabled;
    $('start').disabled = !fixedEnabled;
    $('bank-fill').disabled = running || directExercise || !verification.verified;
  }

  function renderCourseSelect() {
    const courses = loadCourses();
    const select = $('course');
    const list = Object.values(courses).sort((a, b) => (a.name || '').localeCompare(b.name || ''));
    const placeholder = document.createElement('option');
    placeholder.value = '';
    placeholder.textContent = '-- 请选择或新建课程 --';
    const options = [placeholder, ...list.map(c => {
      const opt = document.createElement('option');
      opt.value = String(c.courseId ?? '');
      opt.textContent = `${c.name ?? ''}（${c.courseText ?? ''}）`;
      return opt;
    })];
    select.replaceChildren(...options);
    if (activeCourseId && courses[activeCourseId]) {
      select.value = activeCourseId;
    } else {
      activeCourseId = '';
      select.value = '';
    }
    $('bind-embedded').style.display = embeddedBankNormalized ? '' : 'none';
  }

  function renderChapterOptions() {
    const select = $('chapter');
    const previous = select.value || 'auto';
    const chapterAnswers = activeBank?.chapterAnswers || {};
    const keys = Object.keys(chapterAnswers).sort((a, b) => Number(a) - Number(b));
    const autoOpt = document.createElement('option');
    autoOpt.value = 'auto';
    autoOpt.textContent = '自动识别当前章节';
    const options = [autoOpt, ...keys.map(k => {
      const opt = document.createElement('option');
      opt.value = String(k);
      opt.textContent = `第 ${k} 章（${chapterAnswers[k].length} 题）`;
      return opt;
    })];
    select.replaceChildren(...options);
    select.value = keys.includes(previous) ? previous : 'auto';
  }

  function refreshActiveCourseAndBank() {
    renderCourseSelect();
    const course = getSelectedCourse();
    activeBank = course ? loadCourseBank(course.courseId) : null;
    bankMatcher = createQuestionBankMatcher(activeBank?.questions || []);
    $('bank-count').textContent = String(activeBank?.questions?.length || 0);

    const directExercise = isDirectExercisePage();
    const matchedOnPage = detectMatchingCourses();
    if (!course) {
      if (directExercise) {
        $('course-state').textContent = '当前为直接打开的题目内页（未核验），无法核对课程与章节；已禁用写入与固定题号提交，请从课程作业主入口进入（可先选课程做只读试匹配）。';
      } else if (matchedOnPage.length === 1) {
        $('course-state').textContent = `页面检测到已建课程「${matchedOnPage[0].name}」，请在上方下拉框选择后使用（不自动跨课套用）。`;
      } else if (matchedOnPage.length > 1) {
        $('course-state').textContent = `页面同时命中 ${matchedOnPage.length} 个课程配置，身份不明确，请细化课程标识文本。`;
      } else {
        $('course-state').textContent = '未选择课程。请展开“新建 / 管理课程配置”建立本课程配置。';
      }
      $('bank-info').textContent = '当前未绑定课程，不加载任何题库。';
    } else {
      const verification = coursePageVerification(course);
      if (verification.verified) {
        $('course-state').textContent = `已核对课程：${course.name}`;
      } else if (verification.directExercise) {
        $('course-state').textContent = `未核验（直接题目内页）：已选「${course.name}」，但无法核对课程与章节。已禁用填写与提交，请从课程作业主入口进入；当前仅可使用只读试匹配。`;
      } else {
        $('course-state').textContent = `未核验：${verification.reason}，将阻止写入与提交。`;
      }
      if (activeBank) {
        const chapCount = Object.keys(activeBank.chapterAnswers || {}).length;
        $('bank-info').textContent = `已绑定题库「${activeBank.title}」：${activeBank.questions.length} 题，${chapCount} 章固定答案表`;
      } else {
        $('bank-info').textContent = `课程「${course.name}」尚未导入题库，请点击上方按钮导入 JSON。`;
      }
    }
    renderChapterOptions();
    showDetected();
    syncActionButtons();
  }

  function assertBoundCourse(initialUrl) {
    if (!isSupportedPage()) throw Error('当前页面不属于已支持的雨课堂作业路由，已停止');
    if (initialUrl && location.href !== initialUrl) throw Error('页面地址已改变，已停止');
    const course = getSelectedCourse();
    if (!course) throw Error('尚未选择或建立当前课程配置，已停止（不允许全站自动套用题库）');
    const verification = coursePageVerification(course);
    if (!verification.verified) {
      if (verification.directExercise) {
        throw Error('直接打开的题目内页（/v2/web/iframe-exercise/）无法可靠核对课程身份，已拒绝写入或提交；请从课程作业主入口进入（当前仅可使用只读试匹配）。');
      }
      throw Error(`${verification.reason}，已停止，防止串课`);
    }
    const bank = loadCourseBank(course.courseId);
    if (!bank) throw Error(`课程「${course.name}」尚未绑定本地题库，请先导入 JSON`);
    return { course, bank };
  }

  function assertContext(course, chapter, initialUrl) {
    if (isDirectExercisePage()) {
      throw Error('直接打开的题目内页（/v2/web/iframe-exercise/）无法可靠核对课程和章节，已禁用固定题号填写与提交，请从课程作业主入口进入。');
    }
    assertBoundCourse(initialUrl);
    const detected = chapterFromTitle(chapterTitle());
    if (!detected) {
      throw Error('没有识别到章节作业标题，请从课程作业主入口进入后再开始');
    }
    if (detected !== chapter) {
      throw Error(`当前是第 ${detected} 章，助手选择的是第 ${chapter} 章`);
    }
  }

  function resolveChapter(choice, title, chapterAnswers) {
    if (!chapterAnswers || !Object.keys(chapterAnswers).length) {
      throw Error('当前课程题库不含可用的固定章节答案表，请使用严格题库匹配或补充章节/原题号');
    }
    const detected = chapterFromTitle(title);
    const chapter = choice === 'auto' ? detected : Number(choice);
    if (!chapter || !chapterAnswers[chapter]) {
      throw Error('未能识别章节或当前课程答案表无此章节，请在课程作业页面使用');
    }
    if (detected && detected !== chapter) {
      throw Error(`页面是第 ${detected} 章，请选择自动识别或对应章节`);
    }
    return chapter;
  }

  function stop(message = '已暂停，可核对页面后继续') {
    generation++;
    running = false;
    syncActionButtons();
    status(message);
  }
  function assertCurrent(q) {
    const current = getQuestion();
    if (current.doc !== q.doc || current.item !== q.item || current.number !== q.number || current.kind !== q.kind) throw Error('题目发生变化，已停止');
  }
  function watchedDocuments(docs) {
    const found = new Set(docs);
    function visit(doc, depth) {
      if (depth > 3) return;
      for (const frame of doc.querySelectorAll('iframe')) {
        try {
          const child = frame.contentDocument;
          if (child && !found.has(child)) { found.add(child); visit(child, depth + 1); }
        } catch { /* 跨域验证交由用户手动处理 */ }
      }
    }
    for (const doc of docs) visit(doc, 0);
    return [...found];
  }
  function pageSignal(docs, phrases) {
    for (const doc of watchedDocuments(docs)) {
      for (const node of doc.querySelectorAll('h1, h2, h3, h4, p, span, div')) {
        if (node.closest('#local-chapter-helper')) continue;
        if (phrases.includes(text(node)) && visible(node)) return node;
      }
    }
    return null;
  }
  function checkVerification(docs) {
    if (pageSignal(docs, ['请完成安全核验', '请完成安全验证', '请完成验证码'])) {
      throw Error('需要手动完成安全核验，已暂停。完成验证后请重新操作');
    }
  }
  function locked(q) {
    return q.labels.length > 0 && q.labels.every(label => label.classList.contains('is-disabled') || inputOf(label)?.disabled);
  }
  async function fillLabels(q, wanted, active) {
    if (q.labels.some(label => label.classList.contains('is-disabled') || inputOf(label)?.disabled)) {
      throw Error('选项不可编辑，可能已提交或页面尚未就绪');
    }
    const changes = q.kind === 'multiple'
      ? q.labels.filter(label => checked(label) !== wanted.includes(label))
      : wanted.filter(label => !checked(label));
    for (const label of changes) {
      if (!active()) throw Error('已暂停');
      checkVerification([q.doc, document]);
      assertCurrent(q);
      label.click();
      await wait(160);
    }
    if (!active()) throw Error('已暂停');
    assertCurrent(q);
    if (q.labels.some(label => checked(label) !== wanted.includes(label))) {
      throw Error('选择结果校验未通过，已停止，请检查页面');
    }
  }
  async function fill(q, answer, mode, active) {
    const wanted = desiredLabels(q, answer, mode);
    await fillLabels(q, wanted, active);
  }

  function createRecovery(q, course, chapter, answer, mode, active, initialUrl) {
    const docs = q.doc === document ? [document] : [q.doc, document];
    const handledErrors = new WeakSet();
    const existingError = pageSignal(docs, ['网络异常', '网络异常，请稍后重试', '网络异常，请稍后重试！']);
    if (existingError) handledErrors.add(existingError);
    let retries = 0;
    return async () => {
      checkVerification(docs);
      const failure = pageSignal(docs, ['网络异常', '网络异常，请稍后重试', '网络异常，请稍后重试！']);
      if (!failure || handledErrors.has(failure)) return null;
      assertContext(course, chapter, initialUrl);
      assertCurrent(q);
      if (locked(getQuestion())) return null;
      if (retries >= 3) throw Error('当前题网络重试已达3次，已暂停。请检查网络后点击继续');
      handledErrors.add(failure);
      const seconds = 3 * 2 ** retries++;
      status(`第 ${chapter} 章 · 第 ${q.number} 题网络异常\n${seconds} 秒后重试（${retries}/3），可随时暂停`);
      for (let tick = 0; tick < seconds * 5; tick++) {
        await wait(200);
        if (!active()) throw Error('已暂停');
        assertContext(course, chapter, initialUrl);
        checkVerification(docs);
      }
      assertCurrent(q);
      const current = getQuestion();
      if (locked(current)) return null;
      const wanted = desiredLabels(current, answer, mode);
      if (current.labels.some(label => checked(label) !== wanted.includes(label))) throw Error('网络重试前选项发生变化，已停止');
      checkVerification(docs);
      if (!active()) throw Error('已暂停');
      const confirmation = docs.map(pendingSubmission).find(Boolean);
      (confirmation || submitButton(q.doc)).click();
      status(`第 ${chapter} 章 · 第 ${q.number} 题已重试，等待提交结果（${retries}/3）`);
      return { confirmed: !!confirmation };
    };
  }
  function submitButton(doc) {
    const elements = [...doc.querySelectorAll('button, span, div')].filter(el =>
      visible(el) && text(el) === '提交' && !el.closest('#local-chapter-helper'));
    const targets = elements.filter(el => ![...el.children].some(child => text(child) === '提交'));
    if (targets.length !== 1) throw Error('未能唯一识别当前题提交按钮，请手动提交后继续');
    const button = targets[0].closest('button, [role="button"]') || targets[0];
    for (let node = targets[0]; node && node !== doc.body; node = node.parentElement) {
      if (node.disabled || node.getAttribute('aria-disabled') === 'true' || node.classList.contains('is-disabled') || node.classList.contains('is-loading')) throw Error('当前题提交按钮不可用，请检查页面');
    }
    return button;
  }
  async function submitLast(q, course, chapter, answer, mode, active, initialUrl) {
    const docs = q.doc === document ? [document] : [q.doc, document];
    const findConfirmation = () => docs.map(pendingSubmission).find(Boolean);
    const recover = createRecovery(q, course, chapter, answer, mode, active, initialUrl);
    checkVerification(docs);
    assertContext(course, chapter, initialUrl);
    assertCurrent(q);
    const wanted = desiredLabels(q, answer, mode);
    if (q.labels.some(label => checked(label) !== wanted.includes(label))) throw Error('最后一题提交前选项发生变化，已停止');
    if (!active()) return;
    const confirmation = findConfirmation();
    (confirmation || submitButton(q.doc)).click();
    let confirmed = !!confirmation;
    for (let attempt = 0; attempt < 200; attempt++) {
      await wait(150);
      if (!active()) return;
      assertContext(course, chapter, initialUrl);
      const recovered = await recover();
      if (recovered) { confirmed = recovered.confirmed; continue; }
      const pending = findConfirmation();
      if (pending) {
        if (!confirmed) {
          assertCurrent(q);
          confirmed = true;
          pending.click();
        }
        continue;
      }
      const current = getQuestion();
      if (current.number !== q.number) throw Error('最后一题提交后题号改变，请检查页面结果');
      if (locked(current)) return;
    }
    throw Error('已点击最后一题提交，但未确认提交成功，请检查页面结果；助手不会重复提交');
  }
  function nextButton(doc) {
    const elements = [...doc.querySelectorAll('button, a, span, div')].filter(el => inViewport(el) && text(el) === '下一题');
    const targets = elements.filter(el => ![...el.children].some(child => text(child) === '下一题'));
    if (targets.length !== 1) throw Error('无法唯一定位下一题按钮，已停止');
    const target = targets[0];
    const button = target.closest('button, [role="button"]') || target;
    for (let el = target; el && el !== doc.body; el = el.parentElement) {
      if (el.disabled || el.getAttribute('aria-disabled') === 'true' || /(?:^|\s)(?:is-disabled|disabled)(?:\s|$)/.test(el.className || '')) throw Error('下一题按钮不可用');
    }
    return button;
  }

  // 严格题库匹配单题填写（不提交、不翻页、支持选项乱序；需可信课程身份）
  async function fillCurrentByBankMatch() {
    if (running) return;
    running = true;
    const token = ++generation;
    const active = () => generation === token;
    const initialUrl = location.href;
    syncActionButtons();
    try {
      const { course, bank } = assertBoundCourse(initialUrl);
      if (!bank.questions.length) throw Error(`课程「${course.name}」的题库不含完整题目记录`);
      checkVerification([document]);
      const q = getQuestion();
      checkVerification([q.doc, document]);
      if (locked(q)) throw Error('当前题选项已锁定，未修改已提交答案');
      const query = extractReadableQuestion(q);
      const result = createQuestionBankMatcher(bank.questions).match(query);
      if (result.status === 'not_found') throw Error('题库未找到题型、题干与完整选项集均匹配的记录，已暂停');
      if (result.status === 'incomplete_options') throw Error('页面选项不完整或存在重复，已暂停');
      if (result.status === 'conflict') throw Error('题库中存在同题干同选项但答案不同的冲突记录，已暂停，请先修正题库');
      if (result.status !== 'matched' || !result.targetLetters?.length) throw Error('答案无法唯一映射到当前选项顺序，已暂停');

      const wanted = result.targetLetters.map(letter => {
        const matches = q.labels.filter(label => letterOf(label) === letter);
        if (matches.length !== 1) throw Error(`无法唯一定位页面选项 ${letter}`);
        return matches[0];
      });
      await fillLabels(q, wanted, active);
      if (!active()) return;
      const msg = `第 ${q.number} 题已按严格题库匹配填写（未提交）：${result.targetLetters.join('、')}\n答案文字：${result.record.answers.join('；')}`;
      $('match-result').textContent = msg;
      stop(msg);
    } catch (error) {
      if (active()) {
        $('match-result').textContent = error.message;
        stop(error.message);
      }
    } finally {
      if (active()) {
        running = false;
        syncActionButtons();
      }
    }
  }

  // 固定顺序章节模式（需显式勾选启用，且课程、章节、题数全部吻合；直接题目内页禁用）
  async function runFixedOrder(continuous) {
    if (running) return;
    if (isDirectExercisePage()) {
      status('直接打开的题目内页（/v2/web/iframe-exercise/）无法可靠核对课程和章节，已禁用固定题号填写与提交，请从课程作业主入口进入。');
      syncActionButtons();
      return;
    }
    if (!$('fixed-order-enable').checked) {
      status('请先勾选启用“固定顺序章节模式”后再运行。');
      return;
    }
    running = true;
    const token = ++generation;
    const active = () => generation === token;
    const mode = $('judgement').value;
    const delay = Math.max(1000, Math.min(15000, (Number($('delay').value) || 3) * 1000));
    const initialUrl = location.href;
    syncActionButtons();
    try {
      const { course, bank } = assertBoundCourse(initialUrl);
      const chapterAnswers = bank.chapterAnswers || {};
      const chapter = resolveChapter($('chapter').value, chapterTitle(), chapterAnswers);
      assertContext(course, chapter, initialUrl);
      while (active()) {
        assertContext(course, chapter, initialUrl);
        checkVerification([document]);
        const q = getQuestion();
        checkVerification([q.doc, document]);
        if (!q.total) throw Error('未能读取页面总题数，固定顺序模式要求题数明确吻合，已停止');
        if (q.total !== chapterAnswers[chapter].length) {
          throw Error(`页面共 ${q.total} 题，当前课程答案表为 ${chapterAnswers[chapter].length} 题，题数不吻合，已停止`);
        }
        const answer = chapterAnswers[chapter][q.number - 1];
        if (!answer) throw Error(`第 ${q.number} 题超出本章答案范围`);
        status(`[${course.name}] 第 ${chapter} 章 · 第 ${q.number}/${chapterAnswers[chapter].length} 题\n答案：${answer === 'T' ? '正确' : answer === 'F' ? '错误' : answer}`);
        const alreadySubmitted = locked(q);
        if (!alreadySubmitted) await fill(q, answer, mode, active);
        else if (!continuous) throw Error('当前题选项已锁定，未修改已提交答案');
        if (!active()) return;
        if (!continuous) {
          stop(`第 ${q.number} 题已按固定顺序填写，未提交`);
          return;
        }
        if (q.number === chapterAnswers[chapter].length) {
          if (!alreadySubmitted) {
            await wait(delay);
            if (!active()) return;
            status(`第 ${chapter} 章：正在提交最后一题 ${q.number}`);
            await submitLast(q, course, chapter, answer, mode, active, initialUrl);
          }
          if (!active()) return;
          stop(`第 ${chapter} 章已运行至最后一题，选项已锁定。请查看平台完成状态。`);
          return;
        }
        await wait(delay);
        if (!active()) return;
        assertContext(course, chapter, initialUrl);
        assertCurrent(q);
        const dialogDocs = q.doc === document ? [document] : [q.doc, document];
        const findConfirmation = () => dialogDocs.map(pendingSubmission).find(Boolean);
        const recover = createRecovery(q, course, chapter, answer, mode, active, initialUrl);
        checkVerification(dialogDocs);
        if (!findConfirmation()) nextButton(q.doc).click();
        let advanced = false;
        let submittedAt = 0;
        let recoverySubmittedAt = 0;
        let retriedNext = false;
        for (let attempt = 0; attempt < 200; attempt++) {
          await wait(150);
          if (!active()) return;
          assertContext(course, chapter, initialUrl);
          const recovered = await recover();
          if (recovered) {
            submittedAt = recovered.confirmed ? Date.now() : 0;
            recoverySubmittedAt = Date.now();
            retriedNext = false;
            continue;
          }
          const confirmation = findConfirmation();
          if (confirmation) {
            if (submittedAt) {
              if (retriedNext) throw Error('提交后再次出现未提交提示，已停止，请检查当前题是否提交成功');
              continue;
            }
            assertCurrent(q);
            const wanted = desiredLabels(q, answer, mode);
            if (q.labels.some(label => checked(label) !== wanted.includes(label))) throw Error('提交前选择状态发生变化，已停止');
            if (!active()) return;
            status(`第 ${chapter} 章 · 第 ${q.number} 题：正在提交答案 ${answer}`);
            submittedAt = Date.now();
            confirmation.click();
            continue;
          }
          let current;
          try { current = getQuestion(); } catch { continue; }
          if (current.number === q.number) {
            if ((submittedAt || recoverySubmittedAt) && !retriedNext && Date.now() - (submittedAt || recoverySubmittedAt) > 1200 && locked(current)) {
              if (!active()) return;
              retriedNext = true;
              nextButton(current.doc).click();
            }
            continue;
          }
          if (current.number !== q.number + 1) throw Error(`翻页后的题号不是 ${q.number + 1}，已停止`);
          advanced = true;
          await wait(350);
          break;
        }
        if (!advanced) throw Error(submittedAt ? '提交后未进入下一题，已停止，请检查当前题结果或错误提示' : '等待下一题超时，已停止；请检查网络或页面提示');
      }
    } catch (error) {
      if (active()) stop(error.message);
    } finally {
      if (active()) {
        running = false;
        syncActionButtons();
      }
    }
  }

  function showBankMatch(query, { requirePageMatch = true } = {}) {
    const course = getSelectedCourse();
    if (!course) throw Error('请先选择或新建课程配置，再进行试匹配');
    const directExercise = isDirectExercisePage();
    if (requirePageMatch) {
      if (directExercise) {
        if (course.host && course.host !== location.host) {
          throw Error(`当前站点（${location.host}）与课程「${course.name}」绑定站点（${course.host}）不一致，已停止`);
        }
      } else {
        assertBoundCourse();
      }
    }
    const bank = loadCourseBank(course.courseId);
    if (!bank || !bank.questions.length) throw Error(`课程「${course.name}」尚未导入题库 JSON`);
    const result = createQuestionBankMatcher(bank.questions).match(query);
    if (result.status === 'empty') throw Error('请先输入题干');
    if (result.status === 'incomplete_options') throw Error('选项不完整或存在重复选项文字，未匹配');
    if (result.status === 'not_found') throw Error('未找到题型、题干和完整选项均匹配的题目，不会猜测答案。');
    if (result.status === 'conflict') throw Error(`发现 ${result.candidates.length} 条同题干同选项但答案冲突的记录，已暂停，请先核对题库`);
    if (result.status === 'ambiguous') throw Error(`有 ${result.candidates.length} 道同题干题目，请补齐全部选项以唯一区分`);
    if (result.status === 'unmapped') throw Error('找到题干，但答案无法唯一对应当前选项，不会自动选择');
    const row = result.record;
    const loc = row.chapter && row.number ? `第 ${row.chapter} 章第 ${row.number} 题` : (row.number ? `第 ${row.number} 题` : '题库记录');
    const unverifiedNotice = (requirePageMatch && directExercise)
      ? '\n提示：当前为直接题目内页，课程身份未核验；仅允许只读试匹配，请从课程作业主入口进入后再作答。'
      : '';
    $('match-result').textContent = `命中 [${course.name}] ${loc}\n${row.question}\n题库答案：${row.answers.join('；')}\n` +
      (result.targetLetters ? `按当前选项顺序应对应：${result.targetLetters.join('、')}` : '仅题干匹配，尚未核对页面选项顺序') +
      '\n本次为只读试匹配，未勾选、未提交。' + unverifiedNotice;
  }
  function previewAction(fn) {
    if (running) { $('match-result').textContent = '请先暂停当前操作，再试匹配'; return; }
    try { fn(); } catch (error) { $('match-result').textContent = error.message; }
  }

  // 事件绑定
  $('course').onchange = () => {
    if (running) stop('课程已切换，已暂停');
    activeCourseId = $('course').value;
    refreshActiveCourseAndBank();
  };
  $('save-course').onclick = () => {
    if (running) { status('请先暂停后再修改课程配置'); return; }
    const name = $('course-name').value.trim();
    const courseText = $('course-text').value.trim();
    if (!courseText) { status('请填写“页面可见课程名”，用于防止跨课误用'); return; }
    const courses = loadCourses();
    const existing = Object.values(courses).find(c => c.courseText === courseText && (c.host || '') === location.host);
    const courseId = existing ? existing.courseId : ('yk-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6));
    courses[courseId] = {
      courseId,
      name: name || courseText,
      courseText,
      host: location.host,
      updatedAt: Date.now(),
    };
    saveCourses(courses);
    activeCourseId = courseId;
    $('course-name').value = '';
    $('course-text').value = '';
    refreshActiveCourseAndBank();
    status(`已保存课程配置「${courses[courseId].name}」，请为该课程导入题库 JSON。`);
  };
  $('delete-course').onclick = () => {
    if (running) { status('请先暂停后再删除课程配置'); return; }
    const course = getSelectedCourse();
    if (!course) { status('请先选择要删除的课程'); return; }
    const courses = loadCourses();
    delete courses[course.courseId];
    saveCourses(courses);
    removeCourseBank(course.courseId);
    activeCourseId = '';
    refreshActiveCourseAndBank();
    status(`已删除课程「${course.name}」及其本地题库。`);
  };
  $('import-bank').onclick = () => {
    if (running) { status('请先暂停后再导入题库'); return; }
    if (!getSelectedCourse()) { status('请先在上方新建或选择课程，再导入题库（不跨课共享）。'); return; }
    $('bank-file').value = '';
    $('bank-file').click();
  };
  $('bank-file').onchange = async event => {
    const file = event.target.files?.[0];
    if (!file) return;
    const course = getSelectedCourse();
    if (!course) { status('未选择课程，已取消导入'); return; }
    try {
      const parsed = normalizeBankPayload(JSON.parse(await file.text()), file.name.replace(/\.json$/i, ''));
      saveCourseBank(course.courseId, parsed);
      refreshActiveCourseAndBank();
      status(`已为课程「${course.name}」导入题库：${parsed.questions.length} 题，${Object.keys(parsed.chapterAnswers).length} 章固定答案表。建议先试匹配。`);
    } catch (error) {
      status('导入题库失败：' + error.message);
    }
  };
  $('bind-embedded').onclick = () => {
    if (running) { status('请先暂停后再绑定'); return; }
    const course = getSelectedCourse();
    if (!course || !embeddedBankNormalized) { status('请先选择课程，再绑定构建内置题库'); return; }
    saveCourseBank(course.courseId, embeddedBankNormalized);
    refreshActiveCourseAndBank();
    status(`已将构建内置题库显式绑定到课程「${course.name}」（${embeddedBankNormalized.questions.length} 题）。`);
  };
  $('clear-bank').onclick = () => {
    if (running) { status('请先暂停后再清空题库'); return; }
    const course = getSelectedCourse();
    if (!course) { status('请先选择课程'); return; }
    removeCourseBank(course.courseId);
    refreshActiveCourseAndBank();
    status(`已清空课程「${course.name}」的本地题库。`);
  };
  $('fixed-order-enable').onchange = () => {
    syncActionButtons();
    if (!$('fixed-order-enable').checked && running) stop('已关闭固定顺序模式并暂停');
  };
  $('match').onclick = () => previewAction(() => {
    const q = getQuestion();
    const query = extractReadableQuestion(q);
    showBankMatch(query, { requirePageMatch: true });
  });
  $('manual-match').onclick = () => previewAction(() => {
    const lines = $('query').value.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    const stem = [], options = {};
    for (const line of lines) {
      const option = line.match(/^([A-H])[.．、:：]\s*(.+)$/i);
      if (option) {
        const key = option[1].toUpperCase();
        if (key in options) throw Error(`选项 ${key} 重复，请核对输入`);
        options[key] = option[2];
      } else stem.push(line);
    }
    showBankMatch({ question: stem.join(''), options }, { requirePageMatch: false });
  });
  $('bank-fill').onclick = () => { void fillCurrentByBankMatch(); };
  $('single').onclick = () => { void runFixedOrder(false); };
  $('start').onclick = () => { void runFixedOrder(true); };
  $('stop').onclick = () => stop();
  $('chapter').onchange = () => stop('章节已切换，请核对实际作业章节');
  $('judgement').onchange = () => stop('判断题映射已修改，可继续操作');

  function showDetected() {
    if (isDirectExercisePage()) {
      const caption = '当前为直接题目内页，无法核对章节；固定顺序模式已禁用，请从课程作业主入口进入';
      if ($('detected').textContent !== caption) $('detected').textContent = caption;
      return;
    }
    const detected = chapterFromTitle(chapterTitle());
    const chapterAnswers = activeBank?.chapterAnswers || {};
    const caption = detected && chapterAnswers[detected]
      ? `当前识别：第 ${detected} 章，答案表共 ${chapterAnswers[detected].length} 题`
      : detected
        ? `当前识别：第 ${detected} 章（当前课程暂无该章固定答案表）`
        : '尚未识别到章节作业标题';
    if ($('detected').textContent !== caption) $('detected').textContent = caption;
  }

  function syncPanelMount() {
    if (isSupportedPage()) {
      if (document.body && panel.parentNode !== document.body) document.body.append(panel);
      // 仅在非直接题目内页且页面唯一匹配到 1 个已建课程时预选该已核对课程
      if (!activeCourseId && !isDirectExercisePage()) {
        const matched = detectMatchingCourses();
        if (matched.length === 1) {
          activeCourseId = matched[0].courseId;
        }
      }
      refreshActiveCourseAndBank();
    } else if (panel.parentNode) {
      panel.remove();
    }
  }

  syncPanelMount();
  setInterval(() => {
    if (isSupportedPage()) {
      if (document.body && panel.parentNode !== document.body) document.body.append(panel);
      showDetected();
      syncActionButtons();
    } else if (panel.parentNode) {
      panel.remove();
    }
  }, 700);
})();
