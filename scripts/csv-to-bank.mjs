#!/usr/bin/env node
/**
 * 零依赖本地 CSV -> 通用题库 JSON (schemaVersion: 2) 转换器
 *
 * 说明：
 * - 仅处理结构化 UTF-8 CSV（Word / PDF / 截图请先整理为表格导出 UTF-8 CSV，本工具不做通用 OCR 或抓题）。
 * - 校验题型、题干、选项与答案；选择题将答案字母转换为对应选项文字，保留可选的章节与原题号。
 * - 输出成功、跳过、冲突与错误的具体行号和原因。
 *
 * 用法：
 *   node scripts/csv-to-bank.mjs templates/question-bank.template.csv --out local-banks/demo.json
 *   node scripts/csv-to-bank.mjs my-bank.csv --out local-banks/my-bank.json --title "某课程题库"
 *   node scripts/csv-to-bank.mjs my-bank.csv --out local-banks/my-bank.json --allow-partial
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const SCHEMA_VERSION = 2;

export const normalize = value => String(value ?? '').normalize('NFKC')
  .replace(/[\s\p{P}]/gu, '').toLowerCase();

export function booleanKey(value) {
  const key = normalize(value);
  if (['对', '正确', '是', 'true', 't', '√'].includes(key)) return 'true';
  if (['错', '错误', '否', 'false', 'f', '×'].includes(key)) return 'false';
  return '';
}

export function optionKey(type, value) {
  return type === 'judgement' ? (booleanKey(value) || normalize(value)) : normalize(value);
}

export function fingerprint(type, question, optionValues) {
  return JSON.stringify([
    type,
    normalize(question),
    optionValues.map(v => optionKey(type, v)).sort(),
  ]);
}

export function normalizeType(raw) {
  const v = String(raw ?? '').trim().toLowerCase();
  if (['单选', '单选题', 'single'].includes(v)) return 'single';
  if (['多选', '多选题', 'multiple'].includes(v)) return 'multiple';
  if (['判断', '判断题', 'judgement', 'judgment'].includes(v)) return 'judgement';
  return null;
}

/**
 * RFC-4180 CSV 解析器，保留每条逻辑记录在源文件中的 1-based 起始行号。
 */
export function parseCsv(rawText) {
  const text = String(rawText ?? '').replace(/^\uFEFF/, '');
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  let line = 1;
  let rowStartLine = 1;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        if (ch === '\n') line++;
        else if (ch === '\r') {
          line++;
          if (text[i + 1] === '\n') i++;
          field += '\n';
          continue;
        }
        field += ch;
      }
      continue;
    }

    if (ch === '"') {
      if (field.length === 0) {
        inQuotes = true;
      } else {
        field += ch;
      }
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(field);
      rows.push({ line: rowStartLine, cells: row });
      row = [];
      field = '';
      line++;
      rowStartLine = line;
    } else {
      field += ch;
    }
  }

  if (inQuotes) {
    throw new Error(`第 ${rowStartLine} 行存在未闭合的双引号`);
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push({ line: rowStartLine, cells: row });
  }
  return rows;
}

const HEADER_ALIASES = {
  type: ['题型', 'type'],
  question: ['题干', '题目', 'question', 'stem'],
  answer: ['答案', '正确答案', 'answer', 'answers'],
  chapter: ['章节', '章', 'chapter'],
  number: ['原题号', '题号', 'number'],
};

const OPTION_LETTERS = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'];

function mapHeaders(headerCells) {
  const cleaned = headerCells.map(c => String(c ?? '').trim());
  const index = { options: {} };

  for (let i = 0; i < cleaned.length; i++) {
    const col = cleaned[i];
    const lower = col.toLowerCase();
    for (const [field, aliases] of Object.entries(HEADER_ALIASES)) {
      if (aliases.includes(col) || aliases.includes(lower)) {
        index[field] = i;
      }
    }
    const optMatch = col.match(/^(?:选项|option\s*)([A-Ha-h])$/i);
    if (optMatch) {
      index.options[optMatch[1].toUpperCase()] = i;
    }
  }

  const missing = [];
  if (index.type === undefined) missing.push('题型');
  if (index.question === undefined) missing.push('题干');
  if (index.answer === undefined) missing.push('答案');
  if (Object.keys(index.options).length < 2) missing.push('至少两列选项（如 选项A、选项B）');
  if (missing.length) {
    throw new Error(`CSV 表头缺少必需列：${missing.join('、')}`);
  }
  return index;
}

function parsePositiveInt(raw, label) {
  const s = String(raw ?? '').trim();
  if (!s) return null;
  if (!/^\d+$/.test(s) || Number(s) <= 0) {
    throw new Error(`${label}必须为正整数，当前为“${s}”`);
  }
  return Number(s);
}

export function convertCsvToBank(csvText, { title = '本地导入题库' } = {}) {
  const parsedRows = parseCsv(csvText);
  if (!parsedRows.length) {
    throw new Error('CSV 文件为空');
  }
  const header = mapHeaders(parsedRows[0].cells);
  const dataRows = parsedRows.slice(1);

  const succeeded = [];
  const skipped = [];
  const conflicts = [];
  const errors = [];

  const byKey = new Map(); // key -> { line, answerSig, indexInSucceeded, conflicted }
  const byChapterNum = new Map(); // "c:n" -> { line, key }
  const conflictedIndices = new Set();

  for (const { line, cells } of dataRows) {
    const get = idx => (idx === undefined ? '' : String(cells[idx] ?? '').trim());
    if (cells.every(c => !String(c ?? '').trim())) {
      skipped.push({ line, reason: '空行，已跳过' });
      continue;
    }

    try {
      const rawType = get(header.type);
      const type = normalizeType(rawType);
      if (!type) throw new Error(`不支持的题型“${rawType}”（仅支持单选/多选/判断）`);

      const question = get(header.question);
      if (!question || !normalize(question)) throw new Error('题干为空');

      const chapter = parsePositiveInt(get(header.chapter), '章节');
      const number = parsePositiveInt(get(header.number), '原题号');

      const rawOptions = {};
      for (const letter of OPTION_LETTERS) {
        if (header.options[letter] === undefined) continue;
        const val = get(header.options[letter]);
        if (val) rawOptions[letter] = val;
      }

      const rawAnswer = get(header.answer);
      if (!rawAnswer) throw new Error('答案为空');

      let options = {};
      let answers = [];
      let answerLetters;
      let answerBoolean;

      if (type === 'judgement') {
        const optEntries = Object.entries(rawOptions);
        if (optEntries.length === 0) {
          options = { A: '对', B: '错' };
        } else {
          if (optEntries.length !== 2) throw new Error('判断题选项应留空或恰好提供 2 个选项');
          const keys = optEntries.map(([, v]) => booleanKey(v));
          if (!keys.includes('true') || !keys.includes('false')) {
            throw new Error('判断题选项内容须分别表示“对/正确”与“错/错误”');
          }
          options = rawOptions;
        }

        let bKey = booleanKey(rawAnswer);
        if (!bKey && /^[A-Ha-h]$/.test(rawAnswer) && options[rawAnswer.toUpperCase()]) {
          bKey = booleanKey(options[rawAnswer.toUpperCase()]);
        }
        if (!bKey) {
          throw new Error(`判断题答案“${rawAnswer}”无效，请填“对/错”（或“正确/错误/T/F”）`);
        }
        answerBoolean = bKey === 'true';
        answers = [answerBoolean ? '对' : '错'];
      } else {
        const entries = Object.entries(rawOptions);
        if (entries.length < 2) throw new Error('选择题至少需要 2 个非空选项');
        const seenOptKeys = new Set();
        for (const [letter, val] of entries) {
          const nk = normalize(val);
          if (!nk) throw new Error(`选项 ${letter} 无有效文字`);
          if (seenOptKeys.has(nk)) throw new Error(`选项 ${letter} 与其他选项文字重复：“${val}”`);
          seenOptKeys.add(nk);
        }
        options = rawOptions;

        const cleanedAns = rawAnswer.toUpperCase().replace(/[\s,，;；、/|]+/g, '');
        if (!/^[A-H]+$/.test(cleanedAns)) {
          throw new Error(`选择题答案“${rawAnswer}”须为选项字母（如 A 或 AC）`);
        }
        const letters = [...cleanedAns];
        if (new Set(letters).size !== letters.length) {
          throw new Error(`答案包含重复字母：“${rawAnswer}”`);
        }
        if (type === 'single' && letters.length !== 1) {
          throw new Error(`单选题只能有 1 个答案字母，当前为“${rawAnswer}”`);
        }
        for (const letter of letters) {
          if (!options[letter]) {
            throw new Error(`答案字母 ${letter} 在该行没有对应的非空选项`);
          }
        }
        answerLetters = letters;
        answers = letters.map(letter => options[letter]);
      }

      const key = fingerprint(type, question, Object.values(options));
      const answerSig = JSON.stringify(answers.map(a => optionKey(type, a)).sort());

      const existing = byKey.get(key);
      if (existing) {
        if (existing.answerSig === answerSig) {
          skipped.push({ line, reason: `与第 ${existing.line} 行完全重复（题型/题干/选项/答案一致），已跳过` });
        } else {
          existing.conflicted = true;
          conflictedIndices.add(existing.indexInSucceeded);
          conflicts.push({
            line,
            relatedLine: existing.line,
            reason: `与第 ${existing.line} 行题型/题干/完整选项集相同但答案不同，已标记冲突并从输出剔除`,
          });
        }
        continue;
      }

      if (chapter !== null && number !== null) {
        const cnKey = `${chapter}:${number}`;
        const prevCn = byChapterNum.get(cnKey);
        if (prevCn) {
          conflicts.push({
            line,
            relatedLine: prevCn.line,
            reason: `第 ${chapter} 章第 ${number} 题与第 ${prevCn.line} 行章节题号重复，已标记冲突并剔除`,
          });
          conflictedIndices.add(prevCn.indexInSucceeded);
          continue;
        }
      }

      const record = { type, question, options, answers };
      if (chapter !== null) record.chapter = chapter;
      if (number !== null) record.number = number;
      if (answerLetters) record.answerLetters = answerLetters;
      if (answerBoolean !== undefined) record.answerBoolean = answerBoolean;

      const idx = succeeded.length;
      succeeded.push({ line, record });
      byKey.set(key, { line, answerSig, indexInSucceeded: idx, conflicted: false });
      if (chapter !== null && number !== null) {
        byChapterNum.set(`${chapter}:${number}`, { line, key, indexInSucceeded: idx });
      }
    } catch (err) {
      errors.push({ line, reason: err.message });
    }
  }

  const finalQuestions = succeeded
    .filter((_, idx) => !conflictedIndices.has(idx))
    .map(item => item.record);

  const bank = {
    schemaVersion: SCHEMA_VERSION,
    title,
    questions: finalQuestions,
  };

  return {
    bank,
    report: {
      totalDataRows: dataRows.length,
      succeededCount: finalQuestions.length,
      skipped,
      conflicts,
      errors,
    },
  };
}

function formatReport(report) {
  const lines = [
    `解析完成：共扫描 ${report.totalDataRows} 行数据`,
    `  成功：${report.succeededCount} 题`,
    `  跳过：${report.skipped.length} 行`,
    `  冲突：${report.conflicts.length} 处`,
    `  错误：${report.errors.length} 行`,
  ];
  if (report.skipped.length) {
    lines.push('【跳过明细】');
    for (const item of report.skipped) lines.push(`  第 ${item.line} 行：${item.reason}`);
  }
  if (report.conflicts.length) {
    lines.push('【冲突明细】');
    for (const item of report.conflicts) lines.push(`  第 ${item.line} 行（涉及第 ${item.relatedLine} 行）：${item.reason}`);
  }
  if (report.errors.length) {
    lines.push('【错误明细】');
    for (const item of report.errors) lines.push(`  第 ${item.line} 行：${item.reason}`);
  }
  return lines.join('\n');
}

function runCli() {
  const args = process.argv.slice(2);
  if (!args.length || args.includes('--help') || args.includes('-h')) {
    console.log('用法：node scripts/csv-to-bank.mjs <input.csv> [--out <output.json>] [--title <题库标题>] [--allow-partial] [--json-report]');
    process.exit(0);
  }
  const inputPath = path.resolve(process.cwd(), args[0]);
  const getArg = flag => {
    const idx = args.indexOf(flag);
    if (idx === -1) return null;
    if (!args[idx + 1] || args[idx + 1].startsWith('--')) throw new Error(`参数 ${flag} 缺少值`);
    return args[idx + 1];
  };
  const outArg = getArg('--out');
  const title = getArg('--title') || path.basename(inputPath, path.extname(inputPath));
  const allowPartial = args.includes('--allow-partial');
  const jsonReport = args.includes('--json-report');

  const csvText = fs.readFileSync(inputPath, 'utf8');
  const { bank, report } = convertCsvToBank(csvText, { title });

  const hasProblems = report.errors.length > 0 || report.conflicts.length > 0;
  let writtenPath = null;
  if (outArg && (!hasProblems || allowPartial)) {
    const absOut = path.resolve(process.cwd(), outArg);
    fs.mkdirSync(path.dirname(absOut), { recursive: true });
    fs.writeFileSync(absOut, JSON.stringify(bank, null, 2) + '\n', 'utf8');
    writtenPath = absOut;
  }

  if (jsonReport) {
    console.log(JSON.stringify({ writtenPath, report }, null, 2));
  } else {
    console.log(formatReport(report));
    if (writtenPath) {
      console.log(`已输出通用题库 JSON（schemaVersion: ${SCHEMA_VERSION}）：${writtenPath}`);
    } else if (outArg && hasProblems) {
      console.error('存在冲突或错误行，未写入输出文件。请修正后重试，或显式附加 --allow-partial 仅导出无冲突有效行。');
    }
  }

  process.exit(hasProblems ? 2 : 0);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    runCli();
  } catch (err) {
    console.error('转换失败：' + err.message);
    process.exit(1);
  }
}
