import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  SHOTS_DIR,
  addShot,
  createIssue,
  deleteIssue,
  getIssue,
  getSettings,
  listIssues,
  logEvent,
  rekeyIssue,
  removeShot,
  setSettings,
  updateIssue,
} from './lib/db.js';
import { structure } from './lib/ai.js';
import { buildFixPrompt } from './lib/prompt.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(ROOT, 'public');
const PORT = Number(process.env.DC_PORT ?? 7788);
const MAX_BODY = 32 * 1024 * 1024;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
};

/* ------------------------------------------------------------------ helpers */

function send(res, status, body, headers = {}) {
  res.writeHead(status, { 'Cache-Control': 'no-store', ...headers });
  res.end(body);
}

const json = (res, data, status = 200) =>
  send(res, status, JSON.stringify(data), { 'Content-Type': 'application/json; charset=utf-8' });

const fail = (res, message, status = 400) => json(res, { error: message }, status);

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('请求体不是合法 JSON'));
      }
    });
    req.on('error', reject);
  });
}

/** Cheap local guess so a fresh issue looks sane before the AI answers. */
function guessType(text) {
  const t = text.toLowerCase();
  if (/(报错|错误|失败|崩|闪退|白屏|卡住|不刷新|不显示|异常|bug|error|crash|偏差|不对|无法|打不开)/.test(t)) return 'bug';
  if (/(增加|新增|支持|想要|加个|做一个|希望能|feature)/.test(t)) return 'feature';
  if (/(优化|改进|调整|美化|太慢|体验|动画|文案)/.test(t)) return 'opt';
  return 'todo';
}

async function saveShots(issueId, images) {
  const saved = [];
  for (const dataUrl of images.slice(0, 8)) {
    const match = /^data:image\/(png|jpeg|jpg|webp);base64,(.+)$/s.exec(String(dataUrl));
    if (!match) continue;
    const ext = match[1] === 'jpeg' ? 'jpg' : match[1];
    const buf = Buffer.from(match[2], 'base64');
    if (buf.length > 12 * 1024 * 1024) continue;
    const file = `${issueId}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}.${ext}`;
    await fsp.writeFile(path.join(SHOTS_DIR, file), buf);
    addShot(issueId, file);
    saved.push(file);
  }
  return saved;
}

/** Fire-and-forget: the issue is already usable, the AI only improves it. */
function structureInBackground(issueId, raw, hasShots) {
  structure(raw, { hasShots })
    .then((patch) => {
      if (!getIssue(issueId)) return;
      // Re-key first: rekeyIssue compares against the stored type, so it has to
      // run before updateIssue writes the new type in.
      rekeyIssue(issueId, patch.type);
      updateIssue(issueId, { ...patch, ai_state: 'ok', ai_error: '' });
      const after = getIssue(issueId);
      logEvent(issueId, `AI 整理完成 → ${after.key} · ${after.priority}`);
    })
    .catch((err) => {
      updateIssue(issueId, { ai_state: 'error', ai_error: String(err.message).slice(0, 300) });
      logEvent(issueId, `AI 整理失败：${String(err.message).slice(0, 160)}`);
    });
}

function gitHead(repoPath) {
  return new Promise((resolve) => {
    if (!repoPath) return resolve(null);
    execFile(
      'git',
      ['-C', repoPath, 'log', '-1', '--pretty=%h %s'],
      { timeout: 5000 },
      (err, stdout) => {
        if (err) return resolve(null);
        const line = stdout.trim();
        if (!line) return resolve(null);
        const sep = line.indexOf(' ');
        resolve({ sha: line.slice(0, sep), subject: line.slice(sep + 1) });
      },
    );
  });
}

/* ------------------------------------------------------------------- routes */

async function api(req, res, url) {
  const { pathname } = url;
  const method = req.method;
  const idMatch = /^\/api\/issues\/(\d+)(\/[a-z]+)?$/.exec(pathname);

  if (pathname === '/api/state' && method === 'GET') {
    return json(res, { settings: getSettings(), issues: listIssues() });
  }

  if (pathname === '/api/settings' && method === 'PATCH') {
    return json(res, { settings: setSettings(await readBody(req)) });
  }

  if (pathname === '/api/git-head' && method === 'GET') {
    const head = await gitHead(getSettings().project_path);
    return head ? json(res, head) : fail(res, '读不到该目录的 git HEAD', 404);
  }

  if (pathname === '/api/issues' && method === 'POST') {
    const body = await readBody(req);
    const raw = String(body.raw ?? '').trim();
    const images = Array.isArray(body.images) ? body.images : [];
    if (!raw && !images.length) return fail(res, '说一句话，或者贴张图');

    const firstLine = raw.split('\n')[0].trim();
    const issue = createIssue({
      title: (firstLine || '截图待补充').slice(0, 120),
      type: guessType(raw),
      priority: 'P1',
      raw,
      status: 'todo',
      aiState: raw ? 'pending' : 'none',
    });

    await saveShots(issue.id, images);
    if (raw) structureInBackground(issue.id, raw, images.length > 0);
    return json(res, { issue: getIssue(issue.id) }, 201);
  }

  if (idMatch) {
    const id = Number(idMatch[1]);
    const sub = idMatch[2];
    const issue = getIssue(id);
    if (!issue) return fail(res, '工单不存在', 404);

    if (!sub && method === 'PATCH') {
      const body = await readBody(req);
      const updated = updateIssue(id, body);
      if (Array.isArray(body.images) && body.images.length) await saveShots(id, body.images);
      return json(res, { issue: getIssue(updated.id) });
    }

    if (!sub && method === 'DELETE') {
      for (const file of issue.shots) {
        await fsp.rm(path.join(SHOTS_DIR, file), { force: true });
      }
      deleteIssue(id);
      return json(res, { ok: true });
    }

    if (sub === '/prompt' && method === 'GET') {
      return json(res, { text: buildFixPrompt(issue, getSettings()) });
    }

    if (sub === '/reanalyze' && method === 'POST') {
      const raw = issue.raw?.trim() || [issue.title, issue.actual, issue.note].filter(Boolean).join('\n');
      if (!raw) return fail(res, '没有原始描述可以整理');
      updateIssue(id, { ai_state: 'pending', ai_error: '' });
      structureInBackground(id, raw, issue.shots.length > 0);
      return json(res, { issue: getIssue(id) });
    }

    if (sub === '/note' && method === 'POST') {
      const { text } = await readBody(req);
      if (String(text ?? '').trim()) logEvent(id, String(text).trim().slice(0, 500));
      return json(res, { issue: getIssue(id) });
    }

    if (sub === '/shot' && method === 'DELETE') {
      const { file } = await readBody(req);
      if (issue.shots.includes(file)) {
        removeShot(id, file);
        await fsp.rm(path.join(SHOTS_DIR, file), { force: true });
      }
      return json(res, { issue: getIssue(id) });
    }
  }

  return fail(res, '没有这个接口', 404);
}

function serveStatic(res, dir, name, fallback) {
  const safe = path.basename(name || '');
  const file = path.join(dir, safe || fallback);
  if (!file.startsWith(dir) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    return send(res, 404, 'Not found');
  }
  send(res, 200, fs.readFileSync(file), { 'Content-Type': MIME[path.extname(file)] ?? 'application/octet-stream' });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host ?? 'localhost'}`);
  try {
    if (url.pathname.startsWith('/api/')) return await api(req, res, url);
    if (url.pathname.startsWith('/shots/')) {
      return serveStatic(res, SHOTS_DIR, url.pathname.slice('/shots/'.length), '');
    }
    if (url.pathname === '/') return serveStatic(res, PUBLIC_DIR, 'index.html', 'index.html');
    return serveStatic(res, PUBLIC_DIR, url.pathname.slice(1), 'index.html');
  } catch (err) {
    fail(res, err.message ?? '服务器错误', 500);
  }
});

// Loopback only: this is a personal console with no auth by design.
server.listen(PORT, '127.0.0.1', () => {
  console.log(`Dev Console  →  http://127.0.0.1:${PORT}`);
});
