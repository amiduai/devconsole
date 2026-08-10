import { spawn } from 'node:child_process';
import { DATA_DIR } from './db.js';

const TIMEOUT_MS = Number(process.env.DC_AI_TIMEOUT ?? 180_000);
const MODEL = process.env.DC_AI_MODEL ?? '';

const SYSTEM = `你是一个开发工单整理助手。把用户随口说的一句话整理成结构化工单。

只输出一个 JSON 对象，不要任何解释文字，不要代码块围栏。字段：
{
  "title":    "一句话标题，不超过 30 个汉字，写清现象而不是感受",
  "type":     "bug | feature | opt | todo",
  "priority": "P0 | P1 | P2",
  "env":      "运行环境，如「真机 / 微信小程序」「微信开发者工具」；原文没提就填空字符串",
  "repro":    ["复现步骤，一步一项，动词开头"],
  "actual":   "实际发生了什么",
  "expect":   "本应该发生什么"
}

判断规则：
- 报错、崩溃、卡住、数据不对、白屏 → bug
- 想要一个还不存在的能力 → feature
- 已有功能的体验、性能、文案改进 → opt
- 单纯要做的事（配置、调研、上传素材等）→ todo
- P0 = 阻断核心流程或线上不可用；P1 = 影响体验但有路可走；P2 = 可以放一放
- feature / opt / todo 的 repro 可以是空数组，actual / expect 可以是空字符串
- 严格依据原文，绝不编造原文没提到的步骤、页面或报错信息
- 原文用什么语言，输出就用什么语言`;

function runClaude(prompt) {
  return new Promise((resolve, reject) => {
    // --tools "" strips every tool: this call rewrites one sentence, it has no
    // business touching the filesystem or the shell.
    const args = ['-p', '--tools', ''];
    if (MODEL) args.push('--model', MODEL);

    const child = spawn('claude', args, {
      cwd: DATA_DIR,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: process.env,
    });

    let out = '';
    let err = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGKILL');
      reject(new Error(`claude 超时（${Math.round(TIMEOUT_MS / 1000)}s）`));
    }, TIMEOUT_MS);

    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));

    child.on('error', (e) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(e.code === 'ENOENT' ? '找不到 claude 命令，检查 PATH' : e.message));
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0) reject(new Error(err.trim().slice(0, 400) || `claude 退出码 ${code}`));
      else resolve(out);
    });

    child.stdin.end(prompt);
  });
}

function extractJson(text) {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const candidate = fenced ? fenced[1] : text;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start === -1 || end <= start) throw new Error('AI 没有返回 JSON');
  return JSON.parse(candidate.slice(start, end + 1));
}

const TYPES = new Set(['bug', 'feature', 'opt', 'todo']);
const PRIORITIES = new Set(['P0', 'P1', 'P2']);

/**
 * Turn one line of raw text into a structured issue patch.
 * Throws on failure — the caller keeps the raw text as a usable fallback.
 */
export async function structure(raw, { hasShots = false } = {}) {
  const context = hasShots ? '\n\n（用户还附了截图，但你看不到，不要凭空描述截图内容。）' : '';
  const output = await runClaude(`${SYSTEM}\n\n原始描述：\n"""\n${raw}\n"""${context}`);
  const parsed = extractJson(output);

  const title = String(parsed.title ?? '').trim();
  if (!title) throw new Error('AI 返回的标题为空');

  const repro = Array.isArray(parsed.repro)
    ? parsed.repro.map((s) => String(s).trim()).filter(Boolean)
    : String(parsed.repro ?? '').split('\n').map((s) => s.trim()).filter(Boolean);

  return {
    title: title.slice(0, 120),
    type: TYPES.has(parsed.type) ? parsed.type : 'todo',
    priority: PRIORITIES.has(parsed.priority) ? parsed.priority : 'P1',
    env: String(parsed.env ?? '').trim(),
    repro: repro.join('\n'),
    actual: String(parsed.actual ?? '').trim(),
    expect: String(parsed.expect ?? '').trim(),
  };
}
