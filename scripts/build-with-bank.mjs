#!/usr/bin/env node
/**
 * 本地构建脚本：将用户自备的通用 JSON（schemaVersion: 2）或旧版题库 JSON
 * 注入不含题库的源码版 .user.js，输出到 dist/（已被 .gitignore 忽略）。
 *
 * 注意：
 * - 为防止串课，构建注入的题库不会全站自动套用；须在页面中显式绑定到具体课程配置，
 *   或通过下方课程绑定参数在构建时绑定到指定课程。
 *
 * 用法示例：
 *   node scripts/build-with-bank.mjs --yuketang local-banks/course-a.json
 *   node scripts/build-with-bank.mjs --zhihuishu local-banks/course-b.json
 *   node scripts/build-with-bank.mjs --yuketang local-banks/course-a.json --course-id c1 --course-name "课程A" --course-text "课程A全称"
 *   node scripts/build-with-bank.mjs --zhihuishu local-banks/course-b.json --course-id z1 --course-name "课程B" --recruit-course-id rc1 --zhs-course-id 1001 --zhs-recruit-id 2002
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SCHEMA_VERSION, normalizeType, booleanKey } from './csv-to-bank.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function safeJson(data) {
  return JSON.stringify(data)
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

export function normalizeUniversalBank(raw, fallbackTitle = '本地构建题库') {
  if (!raw || typeof raw !== 'object') {
    throw new Error('题库 JSON 格式不正确');
  }

  let title = fallbackTitle;
  let rawQuestions = [];
  let explicitChapterAnswers = {};

  if (raw.schemaVersion === SCHEMA_VERSION) {
    if (!Array.isArray(raw.questions)) throw new Error('schemaVersion=2 的题库必须包含 questions 数组');
    title = String(raw.title || fallbackTitle);
    rawQuestions = raw.questions;
    if (raw.chapterAnswers && typeof raw.chapterAnswers === 'object') {
      explicitChapterAnswers = raw.chapterAnswers;
    }
  } else if (Array.isArray(raw)) {
    // 兼容旧版数组格式（智慧树旧版或雨课堂旧版 QUESTION_BANK 数组）
    rawQuestions = raw;
  } else {
    // 兼容雨课堂旧版 { answers, questionBank }
    if (raw.answers && typeof raw.answers === 'object') {
      explicitChapterAnswers = raw.answers;
    }
    if (Array.isArray(raw.questionBank)) {
      rawQuestions = raw.questionBank;
    } else if (Array.isArray(raw.questions)) {
      rawQuestions = raw.questions;
    }
    if (raw.title) title = String(raw.title);
  }

  const questions = rawQuestions.map((row, i) => {
    if (!row || typeof row !== 'object') throw new Error(`第 ${i + 1} 条题目不是对象`);
    const type = normalizeType(row.type);
    if (!type) throw new Error(`第 ${i + 1} 条题目题型无效：${row.type}`);
    const question = String(row.question ?? '').trim();
    if (!question) throw new Error(`第 ${i + 1} 条题目题干为空`);

    let options = row.options && typeof row.options === 'object' ? { ...row.options } : {};
    if (type === 'judgement' && Object.keys(options).length === 0) {
      options = { A: '对', B: '错' };
    }
    if (type !== 'judgement' && Object.keys(options).length < 2) {
      throw new Error(`第 ${i + 1} 条选择题缺少选项`);
    }

    let answers = [];
    if (Array.isArray(row.answers) && row.answers.length) {
      answers = row.answers.map(v => String(v).trim()).filter(Boolean);
    } else if (Array.isArray(row.answerTexts) && row.answerTexts.length) {
      answers = row.answerTexts.map(v => String(v).trim()).filter(Boolean);
    } else if (type === 'judgement' && typeof row.answerBoolean === 'boolean') {
      answers = [row.answerBoolean ? '对' : '错'];
    }
    if (!answers.length) throw new Error(`第 ${i + 1} 条题目缺少答案文字`);

    const normalized = { type, question, options, answers };
    if (Number.isInteger(row.chapter) && row.chapter > 0) normalized.chapter = row.chapter;
    if (Number.isInteger(row.number) && row.number > 0) normalized.number = row.number;
    if (Array.isArray(row.answerLetters) && row.answerLetters.length) {
      normalized.answerLetters = row.answerLetters.map(l => String(l).trim().toUpperCase());
    }
    if (type === 'judgement') {
      const bKey = typeof row.answerBoolean === 'boolean'
        ? (row.answerBoolean ? 'true' : 'false')
        : booleanKey(answers[0]);
      if (!bKey) throw new Error(`第 ${i + 1} 条判断题答案无法解析为对/错`);
      normalized.answerBoolean = bKey === 'true';
    }
    return normalized;
  });

  const chapterAnswers = {};
  for (const [k, v] of Object.entries(explicitChapterAnswers)) {
    const list = Array.isArray(v)
      ? v.map(x => String(x).trim()).filter(Boolean)
      : String(v ?? '').trim().split(/\s+/).filter(Boolean);
    if (list.length) chapterAnswers[String(k)] = list;
  }

  if (!questions.length && !Object.keys(chapterAnswers).length) {
    throw new Error('题库 JSON 为空：未解析到有效题目或章节答案');
  }

  const out = { schemaVersion: SCHEMA_VERSION, title, questions };
  if (Object.keys(chapterAnswers).length) out.chapterAnswers = chapterAnswers;
  return out;
}

export function buildPlatformScript({ platform, inputPath, outPath, courseBinding = null }) {
  const raw = JSON.parse(fs.readFileSync(inputPath, 'utf8'));
  const normalized = normalizeUniversalBank(raw, path.basename(inputPath, path.extname(inputPath)));

  const isYuketang = platform === 'yuketang';
  const srcPath = isYuketang
    ? path.join(root, 'yuketang', '雨课堂章节答案助手.user.js')
    : path.join(root, 'zhihuishu', '智慧树知识点助手.user.js');
  const finalOut = outPath || (isYuketang
    ? path.join(root, 'dist', 'yuketang', '雨课堂章节答案助手.user.js')
    : path.join(root, 'dist', 'zhihuishu', '智慧树知识点助手.user.js'));

  const bankMarker = isYuketang ? '/* __YUKETANG_EMBEDDED_BANK__ */ null' : '/* __ZHIHUISHU_EMBEDDED_BANK__ */ null';
  const courseMarker = isYuketang ? '/* __YUKETANG_EMBEDDED_COURSE__ */ null' : '/* __ZHIHUISHU_EMBEDDED_COURSE__ */ null';

  let code = fs.readFileSync(srcPath, 'utf8');
  if (!code.includes(bankMarker) || !code.includes(courseMarker)) {
    throw new Error(`未在 ${platform} 源码脚本中找到构建占位符`);
  }
  code = code
    .replace(bankMarker, safeJson(normalized))
    .replace(courseMarker, safeJson(courseBinding));

  fs.mkdirSync(path.dirname(finalOut), { recursive: true });
  fs.writeFileSync(finalOut, code, 'utf8');
  return { outPath: finalOut, bank: normalized };
}

function runCli() {
  const args = process.argv.slice(2);
  const getArg = flag => {
    const idx = args.indexOf(flag);
    if (idx === -1) return null;
    if (!args[idx + 1] || args[idx + 1].startsWith('--')) throw new Error(`参数 ${flag} 缺少值`);
    return args[idx + 1];
  };

  const explicitYk = getArg('--yuketang');
  const explicitZhs = getArg('--zhihuishu');
  const defaultYk = path.join(root, 'local-banks', 'yuketang.json');
  const defaultZhs = path.join(root, 'local-banks', 'zhihuishu.json');

  const courseId = getArg('--course-id');
  const courseName = getArg('--course-name');
  const courseText = getArg('--course-text');
  const courseHost = getArg('--course-host');
  const recruitAndCourseId = getArg('--recruit-course-id');
  const zhsCourseId = getArg('--zhs-course-id');
  const zhsRecruitId = getArg('--zhs-recruit-id');

  let built = 0;

  if (explicitYk || (!explicitZhs && fs.existsSync(defaultYk))) {
    const inputPath = explicitYk ? path.resolve(process.cwd(), explicitYk) : defaultYk;
    const binding = (courseId && courseText)
      ? { courseId, name: courseName || courseText, courseText, host: courseHost || '' }
      : null;
    const res = buildPlatformScript({ platform: 'yuketang', inputPath, courseBinding: binding });
    console.log(`[yuketang] 已生成 ${path.relative(root, res.outPath)}（${res.bank.questions.length} 题${binding ? '，已预绑定课程：' + binding.name : '，未预绑定课程，首次使用需在页面绑定'}）`);
    built++;
  }

  if (explicitZhs || (!explicitYk && fs.existsSync(defaultZhs))) {
    const inputPath = explicitZhs ? path.resolve(process.cwd(), explicitZhs) : defaultZhs;
    const binding = (courseId && (recruitAndCourseId || (zhsCourseId && zhsRecruitId)))
      ? {
          profileId: courseId,
          name: courseName || courseId,
          recruitAndCourseId: recruitAndCourseId || null,
          courseId: zhsCourseId || null,
          recruitId: zhsRecruitId || null,
        }
      : null;
    const res = buildPlatformScript({ platform: 'zhihuishu', inputPath, courseBinding: binding });
    console.log(`[zhihuishu] 已生成 ${path.relative(root, res.outPath)}（${res.bank.questions.length} 题${binding ? '，已预绑定课程：' + binding.name : '，未预绑定课程，首次使用需在页面绑定'}）`);
    built++;
  }

  if (!built) {
    console.log('未找到本地题库文件。用法：');
    console.log('  node scripts/build-with-bank.mjs --yuketang <通用或旧版题库.json> [--course-id <id> --course-name <名> --course-text <页面课程名>]');
    console.log('  node scripts/build-with-bank.mjs --zhihuishu <通用或旧版题库.json> [--course-id <id> --course-name <名> --recruit-course-id <列表ID> --zhs-course-id <课程ID> --zhs-recruit-id <班次ID>]');
    process.exit(1);
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    runCli();
  } catch (err) {
    console.error('构建失败：' + err.message);
    process.exit(1);
  }
}
