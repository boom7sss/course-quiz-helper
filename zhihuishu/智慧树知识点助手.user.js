// ==UserScript==
// @name         课程助手 · 智慧树知识点掌握度助手
// @namespace    oss.course-helper.zhihuishu
// @version      1.1.0
// @description  按课程隔离管理本地题库与运行状态：基于经确认的同课程配置处理灰色遗漏点与答题（不含第三方题库，支持通用 JSON 导入与本地构建）
// @match        https://fusioncourseh5.zhihuishu.com/mastery/*
// @match        https://fusioncourseh5.zhihuishu.com/exam/*
// @match        https://fusioncourseh5.zhihuishu.com/point/*
// @run-at       document-idle
// @grant        none
// @noframes
// ==/UserScript==

(() => {
  'use strict';
  const instance = Symbol.for('oss.course-helper.zhihuishu');
  if (window[instance]) return;
  window[instance] = true;

  // 不含第三方题库；可通过 scripts/build-with-bank.mjs 本地构建注入，或在面板按课程导入本地 JSON。
  // 题库与连续运行状态严格按课程隔离存储，未明确绑定的旧数据或内置题库绝不全站自动套用。
  const SCHEMA_VERSION = 2;
  const COURSES_KEY = 'oss-zhihuishu-courses-v2';
  const BANK_KEY_PREFIX = 'oss-zhihuishu-bank-v2::';
  const BATCH_KEY_PREFIX = 'oss-zhihuishu-batch-v2::';
  const RETURN_KEY_PREFIX = 'oss-zhihuishu-return-v2::';
  const EMBEDDED_BANK = /* __ZHIHUISHU_EMBEDDED_BANK__ */ null;
  const EMBEDDED_COURSE = /* __ZHIHUISHU_EMBEDDED_COURSE__ */ null;

  const normalize = value => String(value ?? '').normalize('NFKC')
    .replace(/[\s\p{P}]/gu, '').toLowerCase();
  const booleanKey = value => {
    const key = normalize(value);
    if (['对', '正确', '是', 'true', 't', '√'].includes(key)) return 'true';
    if (['错', '错误', '否', 'false', 'f', '×'].includes(key)) return 'false';
    return key;
  };
  function normalizeKind(raw) {
    const v = String(raw ?? '').trim().toLowerCase();
    if (['单选', '单选题', 'single'].includes(v)) return '单选';
    if (['多选', '多选题', 'multiple'].includes(v)) return '多选';
    if (['判断', '判断题', 'judgement', 'judgment'].includes(v)) return '判断';
    return null;
  }
  const optionKey = (kind, value) => kind === '判断' ? booleanKey(value) : normalize(value);
  const fingerprint = (kind, stem, values) => JSON.stringify([
    kind, normalize(stem), values.map(value => optionKey(kind, value)).sort(),
  ]);

  function normalizeBankPayload(raw, fallbackTitle = '本地题库') {
    if (!raw || typeof raw !== 'object') throw Error('题库 JSON 格式不正确');
    let title = fallbackTitle;
    let rows;
    if (raw.schemaVersion === SCHEMA_VERSION) {
      if (!Array.isArray(raw.questions)) throw Error('通用题库（schemaVersion=2）缺少 questions 数组');
      title = String(raw.title || fallbackTitle);
      rows = raw.questions;
    } else if (Array.isArray(raw)) {
      rows = raw;
    } else if (Array.isArray(raw.questions)) {
      title = String(raw.title || fallbackTitle);
      rows = raw.questions;
    } else if (Array.isArray(raw.questionBank)) {
      title = String(raw.title || fallbackTitle);
      rows = raw.questionBank;
    } else {
      throw Error('题库 JSON 须为通用格式（schemaVersion=2）或题目数组');
    }

    const questions = rows.map((row, idx) => {
      if (!row || typeof row !== 'object') throw Error('第 ' + (idx + 1) + ' 条题库记录不是对象');
      const kind = normalizeKind(row.type);
      if (!kind) throw Error('第 ' + (idx + 1) + ' 条题库记录题型无效：' + row.type);
      const question = String(row.question ?? '').trim();
      if (!question) throw Error('第 ' + (idx + 1) + ' 条题库记录题干为空');
      let options = row.options && typeof row.options === 'object' ? { ...row.options } : {};
      if (kind === '判断' && Object.keys(options).length === 0) options = { A: '对', B: '错' };
      if (kind !== '判断' && Object.keys(options).length < 2) throw Error('第 ' + (idx + 1) + ' 条选择题缺少选项');
      let answers = [];
      if (Array.isArray(row.answers) && row.answers.length) {
        answers = row.answers.map(v => String(v).trim()).filter(Boolean);
      } else if (Array.isArray(row.answerTexts) && row.answerTexts.length) {
        answers = row.answerTexts.map(v => String(v).trim()).filter(Boolean);
      } else if (kind === '判断' && typeof row.answerBoolean === 'boolean') {
        answers = [row.answerBoolean ? '对' : '错'];
      }
      if (!answers.length) throw Error('第 ' + (idx + 1) + ' 条题库记录缺少答案');
      const normalized = { type: kind, question, options, answers };
      if (Number.isInteger(row.number) && row.number > 0) normalized.number = row.number;
      if (Number.isInteger(row.chapter) && row.chapter > 0) normalized.chapter = row.chapter;
      return normalized;
    });
    if (!questions.length) throw Error('题库 JSON 为空');
    return { schemaVersion: SCHEMA_VERSION, title, questions };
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
  function loadCourseBank(profileId) {
    if (!profileId) return null;
    try {
      const raw = localStorage.getItem(BANK_KEY_PREFIX + profileId);
      if (!raw) return null;
      return normalizeBankPayload(JSON.parse(raw));
    } catch { return null; }
  }
  function saveCourseBank(profileId, bank) {
    try { localStorage.setItem(BANK_KEY_PREFIX + profileId, JSON.stringify(bank)); } catch { /* ignore */ }
  }
  function removeCourseBank(profileId) {
    try { localStorage.removeItem(BANK_KEY_PREFIX + profileId); } catch { /* ignore */ }
  }

  const embeddedBankNormalized = EMBEDDED_BANK ? normalizeBankPayload(EMBEDDED_BANK, EMBEDDED_BANK.title || '构建内置题库') : null;
  if (embeddedBankNormalized && EMBEDDED_COURSE && EMBEDDED_COURSE.profileId &&
      (EMBEDDED_COURSE.recruitAndCourseId || (EMBEDDED_COURSE.courseId && EMBEDDED_COURSE.recruitId))) {
    const existing = loadCourses();
    if (!existing[EMBEDDED_COURSE.profileId]) {
      existing[EMBEDDED_COURSE.profileId] = {
        profileId: String(EMBEDDED_COURSE.profileId),
        name: String(EMBEDDED_COURSE.name || EMBEDDED_COURSE.profileId),
        recruitAndCourseId: EMBEDDED_COURSE.recruitAndCourseId ? String(EMBEDDED_COURSE.recruitAndCourseId) : null,
        listPathname: EMBEDDED_COURSE.listPathname ? String(EMBEDDED_COURSE.listPathname) : null,
        courseId: EMBEDDED_COURSE.courseId ? String(EMBEDDED_COURSE.courseId) : null,
        recruitId: EMBEDDED_COURSE.recruitId ? String(EMBEDDED_COURSE.recruitId) : null,
        updatedAt: Date.now(),
      };
      saveCourses(existing);
    }
    if (!loadCourseBank(EMBEDDED_COURSE.profileId)) {
      saveCourseBank(EMBEDDED_COURSE.profileId, embeddedBankNormalized);
    }
  }

  // 解析已支持的智慧树平台路由；绝不猜测不同页面间的 ID 映射
  function parseRoute(href = location.href) {
    try {
      const url = new URL(href, location.origin);
      if (url.origin !== location.origin) return { kind: 'unsupported' };
      if (url.pathname.startsWith('/mastery/')) {
        return {
          kind: 'list',
          pathname: url.pathname,
          recruitAndCourseId: url.searchParams.get('recruitAndCourseId') || null,
          href: url.href,
        };
      }
      const examMatch = url.pathname.match(/^\/exam\/([^/]+)\/([^/]+)\//);
      if (examMatch) {
        return {
          kind: 'exam',
          courseId: examMatch[1],
          recruitId: examMatch[2],
          examPath: '/exam/' + examMatch[1] + '/' + examMatch[2] + '/',
          resultPath: '/point/' + examMatch[1] + '/' + examMatch[2] + '/',
          href: url.href,
        };
      }
      const resultMatch = url.pathname.match(/^\/point\/([^/]+)\/([^/]+)\//);
      if (resultMatch) {
        return {
          kind: 'result',
          courseId: resultMatch[1],
          recruitId: resultMatch[2],
          examPath: '/exam/' + resultMatch[1] + '/' + resultMatch[2] + '/',
          resultPath: '/point/' + resultMatch[1] + '/' + resultMatch[2] + '/',
          href: url.href,
        };
      }
    } catch { /* ignore */ }
    return { kind: 'unsupported' };
  }

  function coursePaths(course) {
    if (!course || !course.courseId || !course.recruitId) return null;
    return {
      examPath: '/exam/' + course.courseId + '/' + course.recruitId + '/',
      resultPath: '/point/' + course.courseId + '/' + course.recruitId + '/',
    };
  }

  function isSameCourseListUrl(href, course) {
    if (!href || !course || !course.recruitAndCourseId) return false;
    try {
      const url = new URL(href, location.origin);
      if (url.origin !== location.origin) return false;
      if (!url.pathname.startsWith('/mastery/')) return false;
      if (url.searchParams.get('recruitAndCourseId') !== course.recruitAndCourseId) return false;
      if (course.listPathname && url.pathname.replace(/\/+$/, '') !== course.listPathname.replace(/\/+$/, '')) return false;
      return true;
    } catch { return false; }
  }

  function resolvePageCourse(route = parseRoute()) {
    if (route.kind === 'unsupported') return { status: 'unsupported', route };
    const courses = Object.values(loadCourses());
    if (route.kind === 'list') {
      if (!route.recruitAndCourseId) {
        return { status: 'ambiguous', route, reason: '列表页 URL 缺少 recruitAndCourseId 参数，无法确认课程身份，已停止。' };
      }
      const matches = courses.filter(c => c.recruitAndCourseId === route.recruitAndCourseId);
      if (matches.length > 1) {
        return { status: 'ambiguous', route, reason: '本地存在多个相同 recruitAndCourseId 的课程配置，请清理重复配置。' };
      }
      return matches.length === 1
        ? { status: 'matched', route, course: matches[0] }
        : { status: 'unbound', route };
    }
    const matches = courses.filter(c => c.courseId === route.courseId && c.recruitId === route.recruitId);
    if (matches.length > 1) {
      return { status: 'ambiguous', route, reason: '本地存在多个相同课程/班次路径的配置，请清理重复配置。' };
    }
    return matches.length === 1
      ? { status: 'matched', route, course: matches[0] }
      : { status: 'unbound', route };
  }

  const bankIndex = new Map();
  let loadedProfileId = null;
  let loadedBankTitle = '';
  let loadedBankCount = 0;

  function syncBankForCourse(course) {
    const targetId = course ? course.profileId : null;
    const bank = targetId ? loadCourseBank(targetId) : null;
    bankIndex.clear();
    loadedProfileId = targetId;
    loadedBankTitle = bank ? bank.title : '';
    loadedBankCount = bank ? bank.questions.length : 0;
    if (bank) {
      for (const row of bank.questions) {
        const key = fingerprint(row.type, row.question, Object.values(row.options));
        if (!bankIndex.has(key)) bankIndex.set(key, []);
        bankIndex.get(key).push(row);
      }
    }
    return bank;
  }

  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  const shown = node => node && node.getClientRects().length && getComputedStyle(node).visibility === 'visible';
  const read = node => (node?.innerText ?? node?.textContent ?? '').trim();
  const numberedStem = /^(\d+)\s*[.．、]\s*(.+)/s;
  const lettered = /^\s*([A-H])\s*[.．、:：)\s]\s*(.+)$/s;

  const panel = document.createElement('div');
  panel.id = 'local-mastery-helper';
  panel.style.cssText = 'position:fixed;top:68px;left:18px;width:min(350px,calc(100vw - 36px));box-sizing:border-box;z-index:2147483647;background:#162033;color:#fff;border:1px solid #7b81ff;border-radius:10px;padding:12px;font:13px/1.5 system-ui';

  const title = document.createElement('strong');
  title.textContent = '智慧树知识点助手 · 1.1.0';

  const courseBar = document.createElement('div');
  courseBar.style.cssText = 'margin:6px 0;padding:6px 8px;background:#1f2d47;border-radius:6px;font-size:12px;color:#dce3ff';
  const courseInfo = document.createElement('div');
  const courseActions = document.createElement('div');
  courseActions.style.cssText = 'display:flex;gap:6px;flex-wrap:wrap;margin-top:4px;align-items:center';
  const courseNameInput = document.createElement('input');
  courseNameInput.type = 'text';
  courseNameInput.placeholder = '输入本课程名称（如：课程A）';
  courseNameInput.dataset.courseField = 'name';
  courseNameInput.style.cssText = 'width:155px;padding:2px 4px;font-size:12px';
  const createCourseBtn = document.createElement('button');
  createCourseBtn.type = 'button';
  createCourseBtn.dataset.courseAction = 'create';
  createCourseBtn.textContent = '绑定当前页为新课程';
  const linkSelect = document.createElement('select');
  linkSelect.dataset.courseField = 'linkTarget';
  linkSelect.style.cssText = 'max-width:170px;font-size:12px';
  const linkCourseBtn = document.createElement('button');
  linkCourseBtn.type = 'button';
  linkCourseBtn.dataset.courseAction = 'link';
  linkCourseBtn.textContent = '关联当前页路径到该课程';
  const deleteCourseBtn = document.createElement('button');
  deleteCourseBtn.type = 'button';
  deleteCourseBtn.dataset.courseAction = 'delete';
  deleteCourseBtn.textContent = '删除当前课程配置';
  courseActions.append(courseNameInput, createCourseBtn, linkSelect, linkCourseBtn, deleteCourseBtn);

  const bankBar = document.createElement('div');
  bankBar.style.cssText = 'display:flex;gap:6px;align-items:center;flex-wrap:wrap;margin-top:6px;padding-top:6px;border-top:1px solid #304266';
  const bankInfo = document.createElement('span');
  const importBtn = document.createElement('button');
  importBtn.type = 'button';
  importBtn.dataset.bankAction = 'import';
  importBtn.textContent = '导入本课程题库';
  const bindEmbeddedBtn = document.createElement('button');
  bindEmbeddedBtn.type = 'button';
  bindEmbeddedBtn.dataset.bankAction = 'bind-embedded';
  bindEmbeddedBtn.textContent = '绑定构建内置题库';
  bindEmbeddedBtn.hidden = !embeddedBankNormalized;
  const clearBtn = document.createElement('button');
  clearBtn.type = 'button';
  clearBtn.dataset.bankAction = 'clear';
  clearBtn.textContent = '清空本课程题库';
  const bankFile = document.createElement('input');
  bankFile.type = 'file';
  bankFile.accept = '.json,application/json';
  bankFile.style.display = 'none';
  bankBar.append(bankInfo, importBtn, bindEmbeddedBtn, clearBtn, bankFile);
  courseBar.append(courseInfo, courseActions, bankBar);

  const controls = document.createElement('div');
  controls.style.cssText = 'display:flex;gap:6px;margin:8px 0;flex-wrap:wrap';
  for (const [name, caption] of [
    ['preview', '试匹配'],
    ['start', '填写本知识点'],
    ['submit', '填完并提交本块'],
    ['batch', '连续处理灰色块并提交'],
    ['resume', '返回列表并继续'],
    ['stop', '暂停'],
  ]) {
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.action = name;
    button.textContent = caption;
    button.disabled = name === 'stop';
    controls.append(button);
  }
  const message = document.createElement('div');
  message.setAttribute('role', 'status');
  message.style.cssText = 'white-space:pre-wrap;overflow-wrap:anywhere;font:inherit';
  message.textContent = '首次使用请先绑定当前课程并导入题库，建议先点“试匹配”核对。';
  panel.append(title, courseBar, controls, message);

  const action = name => panel.querySelector('[data-action="' + name + '"]');
  const out = textMsg => { panel.querySelector('[role="status"]').textContent = textMsg; };

  function syncCourseUI(resolved) {
    const courses = Object.values(loadCourses());
    if (resolved.status === 'matched') {
      const c = resolved.course;
      syncBankForCourse(c);
      const pathReady = Boolean(c.courseId && c.recruitId);
      const listReady = Boolean(c.recruitAndCourseId);
      courseInfo.textContent = '已绑定课程：' + c.name +
        '（列表ID：' + (listReady ? c.recruitAndCourseId : '未关联') +
        '｜答题路径：' + (pathReady ? (c.courseId + '/' + c.recruitId) : '未关联') + '）';
      courseNameInput.hidden = true;
      createCourseBtn.hidden = true;
      linkSelect.hidden = true;
      linkCourseBtn.hidden = true;
      deleteCourseBtn.hidden = false;
      importBtn.disabled = false;
      clearBtn.disabled = !loadedBankCount;
      bindEmbeddedBtn.hidden = !embeddedBankNormalized;
      bindEmbeddedBtn.disabled = false;
      bankInfo.textContent = loadedBankCount
        ? ('题库：' + loadedBankTitle + '（' + loadedBankCount + ' 题）')
        : '本课程尚未导入题库';
    } else if (resolved.status === 'unbound') {
      syncBankForCourse(null);
      const route = resolved.route;
      const idDesc = route.kind === 'list'
        ? ('列表 recruitAndCourseId=' + route.recruitAndCourseId)
        : ('答题/结果路径 ' + route.courseId + '/' + route.recruitId);
      courseInfo.textContent = '当前页尚未绑定课程（' + idDesc + '）。不会自动套用其他课程题库。';
      courseNameInput.hidden = false;
      createCourseBtn.hidden = false;
      deleteCourseBtn.hidden = true;
      // 仅列出缺少当前页面侧 ID 的已建课程供用户明确关联（绝不自动猜测）
      const linkable = route.kind === 'list'
        ? courses.filter(c => !c.recruitAndCourseId)
        : courses.filter(c => !c.courseId && !c.recruitId);
      if (linkable.length) {
        const prev = linkSelect.value;
        const opts = linkable.map(item => {
          const opt = document.createElement('option');
          opt.value = String(item.profileId ?? '');
          opt.textContent = String(item.name ?? '');
          return opt;
        });
        linkSelect.replaceChildren(...opts);
        linkSelect.value = linkable.some(item => item.profileId === prev) ? prev : linkable[0].profileId;
        linkSelect.hidden = false;
        linkCourseBtn.hidden = false;
      } else {
        linkSelect.replaceChildren();
        linkSelect.hidden = true;
        linkCourseBtn.hidden = true;
      }
      importBtn.disabled = true;
      clearBtn.disabled = true;
      bindEmbeddedBtn.hidden = !embeddedBankNormalized;
      bindEmbeddedBtn.disabled = true;
      bankInfo.textContent = '请先绑定本课程后再导入题库';
    } else if (resolved.status === 'ambiguous') {
      syncBankForCourse(null);
      courseInfo.textContent = resolved.reason;
      courseNameInput.hidden = true;
      createCourseBtn.hidden = true;
      linkSelect.hidden = true;
      linkCourseBtn.hidden = true;
      deleteCourseBtn.hidden = true;
      importBtn.disabled = true;
      clearBtn.disabled = true;
      bindEmbeddedBtn.disabled = true;
      bankInfo.textContent = '课程身份不明确，已停用题库';
    }
  }

  function syncPanel() {
    const resolved = resolvePageCourse();
    if (resolved.status === 'unsupported') {
      panel.remove();
      return;
    }
    if (document.body && panel.parentNode !== document.body) document.body.append(panel);
    syncCourseUI(resolved);

    const kind = resolved.route.kind;
    const quiz = kind === 'exam';
    const list = kind === 'list';
    const result = kind === 'result';
    for (const button of controls.children) {
      const name = button.dataset.action;
      button.hidden = name === 'batch' ? !list : name === 'resume' ? !result :
        name !== 'stop' && !quiz;
    }
    const course = resolved.status === 'matched' ? resolved.course : null;
    const batch = course ? getBatch(course.profileId, { notifyExpired: true }) : null;
    const canOperate = Boolean(course && loadedBankCount > 0);
    action('stop').disabled = !running && !batch;
    action('resume').disabled = !canOperate || Boolean(batch);
    action('batch').disabled = !canOperate || Boolean(batch);
    action('start').disabled = !canOperate || running || Boolean(batch);
    action('submit').disabled = !canOperate || running || Boolean(batch);
    action('preview').disabled = !canOperate || running;

    if (list && course && !batch && message.textContent.startsWith('首次使用')) {
      out(coursePaths(course)
        ? '已绑定课程「' + course.name + '」。可先进入任一知识点“试匹配”，确认无误后在此启动连续模式。'
        : '已绑定列表课程「' + course.name + '」。首次使用请先手动进入任一知识点答题页，关联答题/结果路径并“试匹配”。');
    }
    if (result && course && !batch && resultReady() &&
        (message.textContent.startsWith('首次使用') || message.textContent.startsWith('已点击右上角提交'))) {
      out('当前块已提交。点“返回列表并继续”可开始处理后续灰块。');
    }
  }

  createCourseBtn.onclick = () => {
    if (running) { out('请先暂停当前任务'); return; }
    const resolved = resolvePageCourse();
    if (resolved.status !== 'unbound') { out('当前页已绑定或身份不明确，无需重复创建。'); return; }
    const route = resolved.route;
    const name = courseNameInput.value.trim() || (route.kind === 'list' ? ('课程-' + route.recruitAndCourseId) : ('课程-' + route.courseId + '/' + route.recruitId));
    const courses = loadCourses();
    const profileId = 'zhs-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6);
    courses[profileId] = {
      profileId,
      name,
      recruitAndCourseId: route.kind === 'list' ? route.recruitAndCourseId : null,
      listPathname: route.kind === 'list' ? route.pathname : null,
      courseId: route.kind !== 'list' ? route.courseId : null,
      recruitId: route.kind !== 'list' ? route.recruitId : null,
      updatedAt: Date.now(),
    };
    saveCourses(courses);
    courseNameInput.value = '';
    syncPanel();
    out('已创建课程配置「' + name + '」，请继续为本课程导入题库 JSON。');
  };

  linkCourseBtn.onclick = () => {
    if (running) { out('请先暂停当前任务'); return; }
    const resolved = resolvePageCourse();
    if (resolved.status !== 'unbound') { out('当前页无需关联。'); return; }
    const targetId = linkSelect.value;
    const courses = loadCourses();
    const target = courses[targetId];
    if (!target) { out('请选择要关联的课程配置。'); return; }
    const route = resolved.route;
    if (route.kind === 'list') {
      if (Object.values(courses).some(c => c.profileId !== targetId && c.recruitAndCourseId === route.recruitAndCourseId)) {
        out('该列表 ID 已被其他课程占用，无法重复关联。');
        return;
      }
      target.recruitAndCourseId = route.recruitAndCourseId;
      target.listPathname = route.pathname;
    } else {
      if (Object.values(courses).some(c => c.profileId !== targetId && c.courseId === route.courseId && c.recruitId === route.recruitId)) {
        out('该答题/结果路径已被其他课程占用，无法重复关联。');
        return;
      }
      target.courseId = route.courseId;
      target.recruitId = route.recruitId;
    }
    target.updatedAt = Date.now();
    saveCourses(courses);
    syncPanel();
    out('已将当前页路径明确关联到课程「' + target.name + '」。建议先点“试匹配”核对。');
  };

  deleteCourseBtn.onclick = () => {
    const resolved = resolvePageCourse();
    if (resolved.status !== 'matched') return;
    if (running || getBatch(resolved.course.profileId)) { out('请先暂停当前任务，再删除课程配置。'); return; }
    const courses = loadCourses();
    const name = resolved.course.name;
    const id = resolved.course.profileId;
    delete courses[id];
    saveCourses(courses);
    removeCourseBank(id);
    clearBatch(id);
    sessionStorage.removeItem(RETURN_KEY_PREFIX + id);
    syncPanel();
    out('已删除课程「' + name + '」的配置、题库和运行状态。');
  };

  importBtn.onclick = () => {
    const resolved = resolvePageCourse();
    if (resolved.status !== 'matched') { out('请先绑定当前课程，再导入题库。'); return; }
    if (running || getBatch(resolved.course.profileId)) { out('请先暂停当前任务，再导入题库。'); return; }
    bankFile.value = '';
    bankFile.click();
  };
  bankFile.onchange = async event => {
    const file = event.target.files?.[0];
    if (!file) return;
    const resolved = resolvePageCourse();
    if (resolved.status !== 'matched') { out('未绑定当前课程，已取消导入。'); return; }
    try {
      const parsed = normalizeBankPayload(JSON.parse(await file.text()), file.name.replace(/\.json$/i, ''));
      saveCourseBank(resolved.course.profileId, parsed);
      syncPanel();
      out('已为课程「' + resolved.course.name + '」导入本地题库：' + parsed.questions.length + ' 题。建议先点“试匹配”核对。');
    } catch (error) {
      out('导入题库失败：' + error.message);
    }
  };
  bindEmbeddedBtn.onclick = () => {
    const resolved = resolvePageCourse();
    if (resolved.status !== 'matched' || !embeddedBankNormalized) { out('请先绑定当前课程。'); return; }
    if (running || getBatch(resolved.course.profileId)) { out('请先暂停当前任务。'); return; }
    saveCourseBank(resolved.course.profileId, embeddedBankNormalized);
    syncPanel();
    out('已将构建内置题库显式绑定到课程「' + resolved.course.name + '」（' + embeddedBankNormalized.questions.length + ' 题）。');
  };
  clearBtn.onclick = () => {
    const resolved = resolvePageCourse();
    if (resolved.status !== 'matched') return;
    if (running || getBatch(resolved.course.profileId)) { out('请先暂停当前任务，再清空题库。'); return; }
    removeCourseBank(resolved.course.profileId);
    syncPanel();
    out('已清空课程「' + resolved.course.name + '」的本地题库。');
  };

  function findQuestion() {
    const areas = [...document.querySelectorAll('ul.question-item')].filter(shown);
    if (areas.length !== 1) throw Error('未能唯一识别当前题，请打开知识点的答题页面');
    const area = areas[0];
    const headings = [...area.querySelectorAll('.quest-title .option-name, .quest-title')].filter(shown);
    const heading = headings.map(read).map(value => value.match(numberedStem)).find(Boolean);
    if (!heading) throw Error('未能读取题号和题干');
    const kind = read(area).match(/^(单选|多选|判断)题/m)?.[1]
      || [...area.querySelectorAll('span,div,p')].filter(shown).map(read).find(t => /^(单选|多选|判断)题$/.test(t))?.slice(0, -1);
    if (!kind) throw Error('未能读取题型');
    const entries = [];
    const nodes = [...area.querySelectorAll('label,button,li,div,p,span,[role="radio"],[role="checkbox"]')]
      .filter(node => shown(node) && !node.closest('.quest-title'));
    const candidateText = node => {
      const value = read(node).replace(/\s+/g, ' ');
      if (kind === '判断') {
        const key = booleanKey(value);
        if (key === 'true' || key === 'false') return value;
        const m = value.match(lettered);
        return m && ['true', 'false'].includes(booleanKey(m[2])) ? m[2] : '';
      }
      const m = value.match(lettered);
      if (!m || /(?:^|\s)[A-H][.．、:：)]\s*/.test(m[2])) return '';
      return m[2];
    };
    for (const node of nodes) {
      const value = candidateText(node);
      if (!value) continue;
      if (nodes.some(child => child !== node && node.contains(child) &&
          optionKey(kind, candidateText(child)) === optionKey(kind, value))) continue;
      entries.push({ node, value });
    }
    if (entries.length < 2 || entries.length > 8 ||
        new Set(entries.map(entry => optionKey(kind, entry.value))).size !== entries.length) {
      throw Error('选项读取不完整或有重复，已停在第 ' + heading[1] + ' 题');
    }
    for (const entry of entries) {
      let row = entry.node;
      while (row.parentElement && row.parentElement !== area &&
             !entries.some(other => other !== entry && row.parentElement.contains(other.node))) row = row.parentElement;
      entry.row = row;
    }
    return {
      number: Number(heading[1]), kind, stem: heading[2], entries,
      key: fingerprint(kind, heading[2], entries.map(entry => entry.value)),
    };
  }

  function lookup(question) {
    const resolved = resolvePageCourse();
    if (resolved.status !== 'matched') throw Error('当前页未绑定课程配置，已停止，防止串课。');
    if (loadedProfileId !== resolved.course.profileId) syncBankForCourse(resolved.course);
    if (!bankIndex.size) throw Error('课程「' + resolved.course.name + '」尚未导入本地题库，请先导入 JSON。');
    const candidates = bankIndex.get(question.key) || [];
    if (!candidates.length) throw Error('第 ' + question.number + ' 题未找到题干和全部选项都对应的题库记录：\n' + question.stem);
    const answers = row => JSON.stringify(row.answers.map(value => optionKey(question.kind, value)).sort());
    if (!candidates.every(row => answers(row) === answers(candidates[0]))) {
      throw Error('第 ' + question.number + ' 题在题库中有多条答案不同的冲突记录，已暂停，请手动核对');
    }
    const record = candidates[0];
    const selected = new Set(record.answers.map(value => optionKey(question.kind, value)));
    if (!selected.size || question.entries.filter(entry => selected.has(optionKey(question.kind, entry.value))).length !== selected.size) {
      throw Error('第 ' + question.number + ' 题的答案无法对应到页面选项');
    }
    return { record, selected };
  }

  function isSelected(row) {
    const controlsList = [row, ...row.querySelectorAll('input,[aria-checked],[aria-selected],[aria-pressed],[class]')];
    return controlsList.some(node => ((node.type === 'radio' || node.type === 'checkbox') && node.checked)
      || ['aria-checked', 'aria-selected', 'aria-pressed'].some(name => node.getAttribute(name) === 'true')
      || [...node.classList].some(name => /(^|[-_])(?:checked|selected|active)(?:$|[-_])/i.test(name)
        && !/(?:^|[-_])(?:un|not|no|non|is-not)[-_]?(?:checked|selected|active)/i.test(name)));
  }

  const findControl = caption => {
    const matches = value => value.replace(/[\s↗↑→➜➚]+$/u, '') === caption;
    const candidates = [...document.querySelectorAll('button,[role="button"],a,div,span')]
      .filter(node => !panel.contains(node) && shown(node) && matches(read(node)));
    const nodes = new Set(candidates.map(node => node.closest('button,[role="button"],a') || node));
    const targets = [...nodes].filter(node => ![...nodes].some(other => other !== node && other.contains(node)));
    if (targets.length > 1) throw Error('未能唯一识别“' + caption + '”按钮');
    return targets[0] || null;
  };
  function questionCount() {
    const headings = [...document.querySelectorAll('h1,h2,h3,h4,div,span,p')]
      .filter(node => shown(node) && read(node) === '答题卡' &&
        ![...node.children].some(child => read(child) === '答题卡'));
    if (headings.length !== 1) return null;
    for (let card = headings[0].parentElement; card && card !== document.body; card = card.parentElement) {
      const copy = read(card);
      if (!copy.includes('客观题') || !copy.includes('未作答')) continue;
      if (card.querySelector('ul.question-item')) return null;
      const numbers = [...card.querySelectorAll('button,a,li,div,span,p')]
        .filter(node => shown(node) && /^\d+$/.test(read(node)) &&
          ![...node.children].some(child => read(child) === read(node)))
        .map(node => Number(read(node))).sort((a, b) => a - b);
      return numbers.length && numbers.every((number, index) => number === index + 1) ? numbers.length : null;
    }
    return null;
  }
  const disabled = node => {
    for (let element = node; element && element !== document.body; element = element.parentElement) {
      if (element.disabled || element.getAttribute('aria-disabled') === 'true'
          || [...element.classList].some(name => /(?:^|[-_])disabled(?:$|[-_])/i.test(name))
          || getComputedStyle(element).pointerEvents === 'none') return true;
    }
    return false;
  };
  function topSubmitControl() {
    const caption = value => /^提交[\s↗↑→➜➚]*$/u.test(value);
    const inHeader = node => {
      const bounds = node.getBoundingClientRect();
      return bounds.top >= 0 && bounds.top < 160 && bounds.left >= innerWidth * 0.55 &&
        bounds.width > 0 && bounds.height > 0 && bounds.right <= innerWidth + 2;
    };
    const labels = [...document.querySelectorAll('button,[role="button"],a,div,span')]
      .filter(node => !panel.contains(node) && shown(node) && inHeader(node) && caption(read(node)));
    const targets = new Set(labels.map(node => {
      const button = node.closest('button,[role="button"],a');
      if (button && inHeader(button)) return button;
      while (node.parentElement && inHeader(node.parentElement) && caption(read(node.parentElement))) {
        node = node.parentElement;
      }
      return node;
    }));
    return targets.size === 1 ? [...targets][0] : null;
  }
  class ManualSubmit extends Error {}
  async function clickAndVerifySubmission(id, url, question, total, resultPathPrefix) {
    out('已核对全部 ' + total + ' 题，等待页面保存最后一题…');
    await pause(1100);
    requireRunning(id, url);
    sameQuestion(question);
    const submit = topSubmitControl();
    if (!submit || disabled(submit)) throw new ManualSubmit('未识别到右上角可用的提交按钮，请手动提交。');
    const rect = submit.getBoundingClientRect();
    const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    if (!hit || !submit.contains(hit)) throw new ManualSubmit('提交按钮被其他界面遮挡，请处理页面提示后手动提交。');
    let clickTarget = hit;
    while (clickTarget !== submit && typeof clickTarget.click !== 'function') {
      clickTarget = clickTarget.parentElement;
    }
    if (typeof clickTarget.click !== 'function') throw new ManualSubmit('无法点击页面的提交控件，请手动提交。');
    clickTarget.click();
    out('已点击右上角提交，等待结果页…');
    for (let attempt = 0; attempt < 32; attempt++) {
      await pause(250);
      if (id !== runId) return;
      if (resultPathPrefix && location.pathname.startsWith(resultPathPrefix)) return;
      requireRunning(id, url);
      const dialog = [...document.querySelectorAll('[role="dialog"],[aria-modal="true"],.el-message-box,.el-dialog')]
        .find(node => shown(node) && /提交|交卷/.test(read(node)));
      if (dialog) throw new ManualSubmit('平台弹出了提交确认框，请在页面上点确认。');
    }
    throw new ManualSubmit('8 秒未进入结果页。请检查页面提示，必要时手动点右上角提交。');
  }

  let runId = 0;
  let running = false;
  function setRunning(value) {
    running = value;
    action('start').disabled = value;
    action('submit').disabled = value;
    action('preview').disabled = value;
    action('stop').disabled = !value;
  }
  function requireRunning(id, url) {
    if (id !== runId) throw Error('已暂停');
    if (location.href !== url) throw Error('页面已切换，已停止');
    if (/请完成安全核验|请完成安全验证|请完成验证码/.test(read(document.body))) throw Error('页面要求人工核验，已暂停');
  }
  function sameQuestion(initial) {
    const current = findQuestion();
    if (current.number !== initial.number || current.key !== initial.key) throw Error('题目已变化，已暂停');
    return current;
  }
  async function choose(question, selected, id, url) {
    const wanted = entry => selected.has(optionKey(question.kind, entry.value));
    for (let i = 0; i < question.entries.length; i++) {
      requireRunning(id, url);
      const current = sameQuestion(question);
      if (current.entries.map(entry => entry.value).join('\n') !== question.entries.map(entry => entry.value).join('\n')) {
        throw Error('选项顺序已变化，已暂停');
      }
      const entry = current.entries[i];
      const wasSelected = isSelected(entry.row);
      if (wasSelected === wanted(entry) || (question.kind !== '多选' && !wanted(entry))) continue;
      if (disabled(entry.row)) throw Error('第 ' + question.number + ' 题选项不可点击');
      entry.node.click();
      await pause(220);
      requireRunning(id, url);
      const after = sameQuestion(question);
      if (after.entries[i].value !== entry.value || isSelected(after.entries[i].row) !== wanted(entry)) {
        throw Error('第 ' + question.number + ' 题选项状态无法确认。请核对页面，正确选项：' +
          question.entries.filter(wanted).map(item => item.value).join('；'));
      }
    }
    const current = sameQuestion(question);
    if (!current.entries.every(entry => isSelected(entry.row) === wanted(entry))) {
      throw Error('第 ' + question.number + ' 题选项状态未通过核对，未翻页');
    }
  }

  action('preview').onclick = () => {
    try {
      const question = findQuestion();
      const { record } = lookup(question);
      out('当前第 ' + question.number + ' 题 · 题库' + (record.number ? '第 ' + record.number + ' 题' : '无编号题') + '\n' + record.answers.join('；'));
    } catch (error) { out(error.message); }
  };

  async function run(submitWhenDone, batchProfileId = null) {
    if (running) return;
    const resolved = resolvePageCourse();
    if (resolved.status !== 'matched' || resolved.route.kind !== 'exam') {
      out('当前答题页未绑定课程配置，已停止。');
      return;
    }
    const course = resolved.course;
    if (batchProfileId && batchProfileId !== course.profileId) {
      out('检测到答题页课程与连续任务不一致，已停止，防止串课。');
      return;
    }
    const paths = coursePaths(course);
    setRunning(true);
    const id = ++runId;
    const url = location.href;
    let filled = 0;
    try {
      let question = findQuestion();
      const total = submitWhenDone ? questionCount() : null;
      if (submitWhenDone && (question.number !== 1 || !total)) {
        throw Error('自动提交要从第 1 题开始，并能读取完整答题卡。你也可以用“填写本知识点”后手动提交。');
      }
      for (let step = 0; step < 100; step++) {
        requireRunning(id, url);
        const { record, selected } = lookup(question);
        out('第 ' + question.number + ' 题：' + record.answers.join('；'));
        await choose(question, selected, id, url);
        requireRunning(id, url);
        sameQuestion(question);
        filled++;
        const next = findControl('下一题');
        if (submitWhenDone && question.number === total) {
          if (filled !== total || questionCount() !== total || (next && !disabled(next))) {
            throw Error('末题状态或答题卡题数无法确认，请核对后手动提交。');
          }
          if (batchProfileId) updateBatch(batchProfileId, { phase: 'result', resultEnteredAt: 0, openedAt: Date.now() });
          await clickAndVerifySubmission(id, url, question, total, paths?.resultPath);
          return;
        }
        if (!next || disabled(next)) {
          if (submitWhenDone) throw Error('还没核对到最后一题，但“下一题”已不可用。已停止，请检查答题卡。');
          out('已核对本次 ' + filled + ' 题，下一题按钮不可用。请看右侧答题卡，确认全部作答后手动提交。');
          return;
        }
        next.click();
        const previous = question;
        let arrived = false;
        for (let attempt = 0; attempt < 30; attempt++) {
          await pause(140);
          requireRunning(id, url);
          try { question = findQuestion(); } catch { continue; }
          if (question.number === previous.number) continue;
          if (question.number !== previous.number + 1) throw Error('翻页后题号不连续，已暂停');
          arrived = true;
          break;
        }
        if (!arrived) throw Error('等待下一题超时，请核对页面');
      }
      throw Error('已达到单次处理上限，请核对答题卡');
    } catch (error) {
      if (id === runId) {
        if (batchProfileId && error instanceof ManualSubmit && getBatch(batchProfileId)?.phase === 'result') {
          out(error.message + ' 进入结果页后会返回列表并继续。');
        } else {
          if (batchProfileId) clearBatch(batchProfileId);
          out(error.message);
        }
      }
    } finally {
      if (id === runId) setRunning(false);
    }
  }

  action('start').onclick = () => run(false);
  action('submit').onclick = () => run(true);
  action('stop').onclick = () => {
    const resolved = resolvePageCourse();
    if (resolved.status === 'matched') clearBatch(resolved.course.profileId);
    runId++;
    setRunning(false);
    out('已暂停，请核对当前题。');
  };

  // 按课程隔离的连续模式状态机
  const RETURN_WAIT_TIMEOUT_MS = 20000;
  const ZERO_CONFIRM_STREAK = 3;
  let steering = false;

  function batchKey(profileId) { return BATCH_KEY_PREFIX + profileId; }
  function returnKey(profileId) { return RETURN_KEY_PREFIX + profileId; }

  function getBatch(profileId, { notifyExpired = false } = {}) {
    if (!profileId) return null;
    try {
      const raw = sessionStorage.getItem(batchKey(profileId));
      if (!raw) return null;
      const state = JSON.parse(raw);
      if (!state || state.origin !== location.origin || state.profileId !== profileId) return null;
      if (state.deadline <= Date.now()) {
        sessionStorage.removeItem(batchKey(profileId));
        if (notifyExpired) out('连续模式状态已超过 180 秒有效期，已自动停止。请核对页面后重新启动。');
        return null;
      }
      return state;
    } catch { return null; }
  }
  function clearBatch(profileId) {
    if (profileId) sessionStorage.removeItem(batchKey(profileId));
  }
  function updateBatch(profileId, changes) {
    const state = getBatch(profileId);
    if (!state) throw Error('连续模式已暂停或超时');
    sessionStorage.setItem(batchKey(profileId), JSON.stringify({ ...state, ...changes, deadline: Date.now() + 180000 }));
  }

  function currentListUrl(course) {
    return isSameCourseListUrl(location.href, course) && read(document.body).includes('遗漏点') ? location.href : null;
  }
  function checkedListUrl(value, course) {
    if (!value || !course) return null;
    return isSameCourseListUrl(value, course) ? new URL(value, location.origin).href : null;
  }
  function resultReady() {
    const page = read(document.body).replace(/\s+/g, '');
    return page.includes('总题数') && page.includes('已答对') && page.includes('查看作答记录与解析');
  }
  function resultBackControl() {
    const candidates = [...document.querySelectorAll('button,a,[role="button"],div,span,svg,i,img')].filter(node => {
      if (panel.contains(node) || !shown(node)) return false;
      if (read(node) && !/^(返回|←|‹|〈|❮)$/.test(read(node))) return false;
      const rect = node.getBoundingClientRect();
      if (rect.left < -20 || rect.left > 88 || rect.top < 0 || rect.top > 115 ||
          rect.width < 12 || rect.width > 72 || Math.abs(rect.width - rect.height) > 18) return false;
      const hint = ['aria-label', 'title', 'data-icon', 'class'].map(name => node.getAttribute(name) || '').join(' ');
      return /返回|arrow[-_ ]?left|chevron[-_ ]?left|\bback\b/i.test(hint) ||
        node.matches('button,a,[role="button"]') || getComputedStyle(node).cursor === 'pointer';
    });
    const outer = candidates.filter(node => !candidates.some(other => other !== node && other.contains(node)));
    return outer.length === 1 ? outer[0] : null;
  }
  function returnToList(state, course) {
    const listUrl = checkedListUrl(state.listUrl || sessionStorage.getItem(returnKey(course.profileId)), course);
    if (listUrl) {
      updateBatch(course.profileId, {
        phase: 'return',
        listUrl,
        scanMisses: 0,
        zeroStreak: 0,
        nextScanAt: 0,
        returnStartedAt: Date.now(),
      });
      out('提交成功，正在返回掌握度列表…');
      location.assign(listUrl);
      return;
    }
    updateBatch(course.profileId, { phase: 'find-list', returnTried: true, openedAt: Date.now() });
    const back = resultBackControl();
    if (back) {
      try {
        out('正在点击结果页的返回箭头…');
        hitCenter(back);
        return;
      } catch { /* 保持状态等待手动返回 */ }
    }
    out('请点页面左上角箭头，回到本课程列表后会自动继续。');
  }

  function greyTile(node) {
    const { width, height } = node.getBoundingClientRect();
    const rgb = getComputedStyle(node).backgroundColor.match(/^rgb\(\s*(\d+),\s*(\d+),\s*(\d+)\s*\)$/);
    if (!rgb || width < 28 || width > 165 || height < 28 || height > 165 ||
        Math.abs(width - height) > Math.max(width, height) * 0.23) return false;
    const channels = rgb.slice(1).map(Number);
    const text = read(node).replace(/\s+/g, '');
    return Math.min(...channels) >= 150 && Math.max(...channels) <= 234 &&
      Math.max(...channels) - Math.min(...channels) <= 12 &&
      text.length >= 3 && text.length <= 60 && /[\u3400-\u9fff]/.test(text) && !text.includes('免考');
  }
  function findTile(state) {
    const tiles = [...document.querySelectorAll('button,[role="button"],a,div,li,span')]
      .filter(node => !panel.contains(node) && shown(node) && greyTile(node));
    const outer = tiles.filter(node => !tiles.some(other => other !== node && other.contains(node)));
    return outer.find(node => !state.seen.includes(tileKey(node)));
  }
  function tileKey(tile) {
    const positions = [];
    for (let node = tile; node.parentElement && positions.length < 6; node = node.parentElement) {
      positions.unshift([...node.parentElement.children].indexOf(node));
    }
    return positions.join('.') + ':' + read(tile).replace(/\s+/g, '');
  }
  function remainingCount() {
    for (const label of document.querySelectorAll('h1,h2,h3,h4,div,p,span')) {
      if (label.textContent.trim() !== '遗漏点个数' || !shown(label)) continue;
      for (let node = label.parentElement, depth = 0; node && depth < 4; node = node.parentElement, depth++) {
        const match = read(node).replace(/\s+/g, '').match(/^遗漏点个数(\d+)$/);
        if (match) return Number(match[1]);
      }
    }
    return null;
  }
  // 修复卡点 1：瞬时 0 不立即结束，须连续复核 ZERO_CONFIRM_STREAK 次
  function rescanDelay(state, remaining) {
    const misses = state.scanMisses || 0;
    const zeroStreak = state.zeroStreak || 0;
    if (remaining === 0 && zeroStreak + 1 >= ZERO_CONFIRM_STREAK) return null;
    if (misses >= 12) return null;
    return Math.min(1500, 400 + 200 * misses);
  }
  function hitCenter(node) {
    const rect = node.getBoundingClientRect();
    let hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    if (!hit || !node.contains(hit)) throw Error('目标被遮挡，连续模式已停止');
    while (hit !== node && typeof hit.click !== 'function') hit = hit.parentElement;
    hit.click();
  }
  function liftControl(tileName) {
    const hasCaption = node => [node.textContent, node.getAttribute('aria-label')]
      .some(value => /^提升掌握度[^\p{L}\p{N}]*$/u.test(String(value ?? '').replace(/\s+/g, '')));
    const name = normalize(tileName || '').replace(/…+$/u, '');
    const isFront = node => {
      const rect = node.getBoundingClientRect();
      return [0.5, 0.3, 0.7].some(offset => {
        const hit = document.elementFromPoint(rect.left + rect.width * offset, rect.top + rect.height / 2);
        return hit && node.contains(hit);
      });
    };
    const candidates = new Set();
    for (const label of document.querySelectorAll('body *')) {
      if (!hasCaption(label) || panel.contains(label) || !shown(label)) continue;
      const button = label.closest('button,a,[role="button"]');
      let target = button && hasCaption(button) ? button : label;
      while (!button && target.parentElement && target.parentElement !== document.body && hasCaption(target.parentElement)) {
        target = target.parentElement;
      }
      if (!isFront(target)) continue;
      for (let popup = target.parentElement; popup && popup !== document.body; popup = popup.parentElement) {
        const rect = popup.getBoundingClientRect();
        if (rect.width > 580 || rect.height > 420) break;
        const content = [read(popup), popup.textContent || ''].join('\n').normalize('NFKC').replace(/\s+/g, '');
        if (!/掌握度:?0(?:\.0+)?%/.test(content)) continue;
        if (name && !normalize(content).includes(name)) continue;
        candidates.add(target);
        break;
      }
    }
    const targets = [...candidates].filter(node => ![...candidates].some(other => other !== node && other.contains(node)));
    return targets.length === 1 ? targets[0] : null;
  }
  function clickLift(state, course, lift) {
    if (!lift || disabled(lift)) return false;
    updateBatch(course.profileId, { phase: 'entering', openedAt: Date.now() });
    out('已识别“' + state.tileName + '”的提升掌握度，正在进入答题页…');
    lift.click();
    return true;
  }
  async function openGrayTile(tile, state, course) {
    tile.scrollIntoView({ block: 'center', inline: 'nearest' });
    await pause(120);
    if (!getBatch(course.profileId) || !isSameCourseListUrl(location.href, course)) return;
    if (clickLift(state, course, liftControl(state.tileName))) return;
    hitCenter(tile);
    for (let tick = 0; tick < 30; tick++) {
      if (!getBatch(course.profileId) || !isSameCourseListUrl(location.href, course)) return;
      if (clickLift(state, course, liftControl(state.tileName))) return;
      await pause(55);
    }
    if (!tile.isConnected || !getBatch(course.profileId) || !isSameCourseListUrl(location.href, course)) return;
    const rect = tile.getBoundingClientRect();
    const point = { view: window, clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2 };
    const leaf = document.elementFromPoint(point.clientX, point.clientY);
    if (leaf && tile.contains(leaf)) {
      const chain = [];
      for (let node = leaf; node; node = node.parentElement) {
        chain.unshift(node);
        if (node === tile) break;
      }
      leaf.dispatchEvent(new MouseEvent('mouseover', { ...point, bubbles: true }));
      for (const node of chain) node.dispatchEvent(new MouseEvent('mouseenter', point));
    }
    for (let tick = 0; tick < 30; tick++) {
      if (!getBatch(course.profileId) || !isSameCourseListUrl(location.href, course)) return;
      if (clickLift(state, course, liftControl(state.tileName))) return;
      await pause(55);
    }
  }

  async function steerBatch() {
    const resolved = resolvePageCourse();
    if (resolved.status !== 'matched') return;
    const course = resolved.course;
    const state = getBatch(course.profileId, { notifyExpired: true });
    if (!state || steering || running) return;
    const paths = coursePaths(course);
    steering = true;
    try {
      if (/请完成安全核验|请完成安全验证|请完成验证码/.test(read(document.body))) {
        throw Error('请处理页面上的人工核验，连续模式已停止');
      }
      const sameList = isSameCourseListUrl(location.href, course);

      if (state.phase === 'find-list') {
        const listUrl = currentListUrl(course);
        if (listUrl) {
          const validUrl = checkedListUrl(listUrl, course);
          if (validUrl) sessionStorage.setItem(returnKey(course.profileId), validUrl);
          updateBatch(course.profileId, {
            phase: 'list',
            listUrl,
            scanMisses: 0,
            zeroStreak: 0,
            nextScanAt: 0,
            returnStartedAt: Date.now(),
          });
        } else if (paths && location.pathname.startsWith(paths.resultPath) && !state.returnTried && resultReady()) {
          returnToList(state, course);
        } else if (Date.now() - (state.openedAt || Date.now()) > 12000) {
          throw Error('没有回到当前课程掌握度列表，请用页面左上角箭头返回后启动连续模式。');
        }
      } else if (state.phase === 'list' || state.phase === 'return') {
        if (!sameList) {
          if (location.pathname.startsWith('/mastery/')) {
            throw Error('当前掌握度列表属于其他课程，与连续任务不一致，已停止，防止串课。');
          }
          const started = state.returnStartedAt || state.openedAt || Date.now();
          if (Date.now() - started > RETURN_WAIT_TIMEOUT_MS) {
            throw Error('返回掌握度列表超时（20 秒未进入当前课程列表），连续模式已停止。');
          }
          return;
        }
        // 修复卡点 2：同课程列表 URL 无关 query/hash 变化时自动同步 listUrl 并恢复扫描
        if (location.href !== state.listUrl) {
          updateBatch(course.profileId, { listUrl: location.href });
          sessionStorage.setItem(returnKey(course.profileId), location.href);
        }
        if (!read(document.body).includes('遗漏点')) {
          const started = state.returnStartedAt || state.openedAt || Date.now();
          if (Date.now() - started > RETURN_WAIT_TIMEOUT_MS) {
            throw Error('等待掌握度列表就绪超时（20 秒未检测到列表内容），连续模式已停止。');
          }
          out('正在等待掌握度列表加载…');
          return;
        }
        if (state.nextScanAt > Date.now()) return;
        const tile = findTile(state);
        if (!tile) {
          const remaining = remainingCount();
          const delay = rescanDelay(state, remaining);
          if (delay !== null) {
            const attempt = (state.scanMisses || 0) + 1;
            const zeroStreak = remaining === 0 ? (state.zeroStreak || 0) + 1 : 0;
            updateBatch(course.profileId, {
              scanMisses: attempt,
              zeroStreak,
              nextScanAt: Date.now() + delay,
            });
            if (remaining === 0) {
              out('页面暂显示 0 个遗漏点，正在复核列表是否加载完成（' + zeroStreak + '/' + ZERO_CONFIRM_STREAK + '）…');
            } else {
              out((remaining === null ? '等待掌握度列表更新' : '还有 ' + remaining + ' 个遗漏点，正在重扫') +
                '（' + attempt + '/12）…');
            }
            return;
          }
          clearBatch(course.profileId);
          out(remaining === 0
            ? '掌握度列表连续复核仍显示 0 个遗漏点，连续模式已结束。'
            : '重扫后仍未找到可处理的灰块。' + (remaining === null ? '请核对列表。' : '页面显示还剩 ' + remaining + ' 个遗漏点。'));
          return;
        }
        const name = read(tile).replace(/\s+/g, '');
        updateBatch(course.profileId, {
          phase: 'opening',
          tileName: name,
          seen: [...state.seen, tileKey(tile)],
          openedAt: Date.now(),
          scanMisses: 0,
          zeroStreak: 0,
          nextScanAt: 0,
        });
        out('正在打开：' + name);
        await openGrayTile(tile, { ...state, tileName: name }, course);
      } else if (sameList && state.phase === 'opening') {
        const lift = liftControl(state.tileName);
        if (clickLift(state, course, lift)) return;
        if (Date.now() - state.openedAt > 6000) {
          updateBatch(course.profileId, { phase: 'manual-entry', openedAt: Date.now() });
          out('未找到“' + state.tileName + '”可点击的 0% 弹层按钮。若弹层没打开，请先点该灰块，再点“提升掌握度”。进答题页后会接着答。');
        }
      } else if (paths && location.pathname.startsWith(paths.examPath) && ['opening', 'entering', 'manual-entry'].includes(state.phase)) {
        if (![...document.querySelectorAll('ul.question-item')].some(shown)) return;
        updateBatch(course.profileId, { phase: 'answering' });
        void run(true, course.profileId);
      } else if (paths && location.pathname.startsWith(paths.resultPath) && state.phase === 'result') {
        if (!resultReady()) {
          const entered = state.resultEnteredAt || Date.now();
          if (!state.resultEnteredAt) updateBatch(course.profileId, { resultEnteredAt: entered });
          if (Date.now() - entered > RETURN_WAIT_TIMEOUT_MS) {
            throw Error('等待结果页关键信息超时（20 秒），连续模式已停止。');
          }
          return;
        }
        returnToList(state, course);
      } else if (sameList && state.phase === 'result') {
        throw Error('检测到已回到掌握度列表，但上次提交结果页未完成自动接续；请核对上一块状态后重新启动连续模式。');
      } else if (state.phase === 'entering' && Date.now() - state.openedAt > 12000) {
        updateBatch(course.profileId, { phase: 'manual-entry', openedAt: Date.now() });
        out('自动点击后未进入答题页。请手动点“提升掌握度”，进入后会继续。');
      } else if (state.phase === 'manual-entry' && Date.now() - state.openedAt > 60000) {
        throw Error('等待打开答题页超时，连续模式已暂停。');
      }
    } catch (error) {
      clearBatch(course.profileId);
      out(error.message);
    } finally {
      steering = false;
    }
  }

  action('batch').onclick = () => {
    const resolved = resolvePageCourse();
    if (resolved.status !== 'matched') { out('请先在当前列表页绑定课程配置。'); return; }
    const course = resolved.course;
    if (getBatch(course.profileId)) return;
    if (!loadedBankCount) { out('请先为课程「' + course.name + '」导入本地题库 JSON。'); return; }
    if (!coursePaths(course)) {
      out('请先手动进入本课程任一知识点答题页并点击“关联当前页路径到该课程”，脚本不猜测不同页面 ID。');
      return;
    }
    const listUrl = currentListUrl(course);
    if (!listUrl) { out('请在当前已绑定课程的掌握度列表启动（需包含“遗漏点”文案）。'); return; }
    sessionStorage.setItem(returnKey(course.profileId), listUrl);
    sessionStorage.setItem(batchKey(course.profileId), JSON.stringify({
      profileId: course.profileId,
      origin: location.origin,
      listUrl,
      phase: 'list',
      seen: [],
      scanMisses: 0,
      zeroStreak: 0,
      nextScanAt: 0,
      returnStartedAt: Date.now(),
      openedAt: Date.now(),
      deadline: Date.now() + 180000,
    }));
    action('stop').disabled = false;
    out('正在扫描列表中的灰色遗漏点…');
    void steerBatch();
  };

  action('resume').onclick = () => {
    const resolved = resolvePageCourse();
    if (resolved.status !== 'matched' || resolved.route.kind !== 'result' || !resultReady()) return;
    const course = resolved.course;
    if (getBatch(course.profileId)) return;
    if (!loadedBankCount) { out('请先为课程「' + course.name + '」导入本地题库 JSON。'); return; }
    if (!course.recruitAndCourseId) {
      out('当前课程尚未关联掌握度列表 ID，请手动返回列表页后再绑定。');
      return;
    }
    sessionStorage.setItem(batchKey(course.profileId), JSON.stringify({
      profileId: course.profileId,
      origin: location.origin,
      listUrl: null,
      phase: 'result',
      seen: [],
      scanMisses: 0,
      zeroStreak: 0,
      nextScanAt: 0,
      openedAt: Date.now(),
      deadline: Date.now() + 180000,
    }));
    void steerBatch();
  };

  syncPanel();
  setInterval(() => {
    syncPanel();
    void steerBatch();
  }, 500);
})();
