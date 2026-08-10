import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DATA_DIR = path.join(ROOT, 'data');
export const SHOTS_DIR = path.join(DATA_DIR, 'shots');

mkdirSync(SHOTS_DIR, { recursive: true });

export const TYPES = ['bug', 'feature', 'opt', 'todo'];
export const PRIORITIES = ['P0', 'P1', 'P2'];
export const STATUSES = ['todo', 'ai', 'verify', 'done', 'later'];

const PREFIX = { bug: 'BUG', feature: 'FEAT', opt: 'OPT', todo: 'TODO' };

const db = new DatabaseSync(path.join(DATA_DIR, 'console.db'));
db.exec('PRAGMA journal_mode = WAL');

db.exec(`
CREATE TABLE IF NOT EXISTS settings (k TEXT PRIMARY KEY, v TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS counters (type TEXT PRIMARY KEY, n INTEGER NOT NULL DEFAULT 0);

CREATE TABLE IF NOT EXISTS issues (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  key         TEXT NOT NULL UNIQUE,
  title       TEXT NOT NULL,
  type        TEXT NOT NULL,
  priority    TEXT NOT NULL,
  status      TEXT NOT NULL,
  env         TEXT NOT NULL DEFAULT '',
  repro       TEXT NOT NULL DEFAULT '',
  actual      TEXT NOT NULL DEFAULT '',
  expect      TEXT NOT NULL DEFAULT '',
  note        TEXT NOT NULL DEFAULT '',
  raw         TEXT NOT NULL DEFAULT '',
  commit_sha  TEXT NOT NULL DEFAULT '',
  ai_state    TEXT NOT NULL DEFAULT 'none',
  ai_error    TEXT NOT NULL DEFAULT '',
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  done_at     INTEGER
);

CREATE TABLE IF NOT EXISTS shots (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  issue_id   INTEGER NOT NULL,
  file       TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS events (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  issue_id   INTEGER NOT NULL,
  text       TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_issues_status ON issues(status);
CREATE INDEX IF NOT EXISTS idx_shots_issue ON shots(issue_id);
CREATE INDEX IF NOT EXISTS idx_events_issue ON events(issue_id);
`);

const DEFAULT_SETTINGS = {
  project_name: '寻宝时代',
  version: 'v0.1.0',
  project_path: '/Users/jlsk_zcw/WeChatProjects/Treasurehunt',
};

for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) {
  db.prepare('INSERT OR IGNORE INTO settings(k, v) VALUES(?, ?)').run(k, v);
}

// A restart kills any in-flight `claude` child, so nothing will ever finish
// those rows. Clear them now or the UI spins on them forever.
db.prepare(
  `UPDATE issues SET ai_state = 'error', ai_error = '服务重启，整理中断，可点重试'
   WHERE ai_state = 'pending'`,
).run();

const now = () => Date.now();

export function getSettings() {
  const rows = db.prepare('SELECT k, v FROM settings').all();
  return Object.fromEntries(rows.map((r) => [r.k, r.v]));
}

export function setSettings(patch) {
  const stmt = db.prepare('INSERT INTO settings(k, v) VALUES(?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v');
  for (const [k, v] of Object.entries(patch)) {
    if (k in DEFAULT_SETTINGS) stmt.run(k, String(v));
  }
  return getSettings();
}

function nextKey(type) {
  const updated = db.prepare('UPDATE counters SET n = n + 1 WHERE type = ?').run(type);
  if (updated.changes === 0) db.prepare('INSERT INTO counters(type, n) VALUES(?, 1)').run(type);
  const { n } = db.prepare('SELECT n FROM counters WHERE type = ?').get(type);
  return `${PREFIX[type]}-${String(n).padStart(3, '0')}`;
}

export function logEvent(issueId, text) {
  db.prepare('INSERT INTO events(issue_id, text, created_at) VALUES(?, ?, ?)').run(issueId, text, now());
}

export function createIssue({ title, type = 'todo', priority = 'P1', raw = '', status = 'todo', aiState = 'none' }) {
  const t = TYPES.includes(type) ? type : 'todo';
  const ts = now();
  const info = db
    .prepare(
      `INSERT INTO issues(key, title, type, priority, status, raw, ai_state, created_at, updated_at)
       VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(nextKey(t), title, t, PRIORITIES.includes(priority) ? priority : 'P1', status, raw, aiState, ts, ts);
  const id = Number(info.lastInsertRowid);
  logEvent(id, '创建');
  return getIssue(id);
}

const EDITABLE = ['title', 'type', 'priority', 'status', 'env', 'repro', 'actual', 'expect', 'note', 'commit_sha', 'ai_state', 'ai_error'];

export function updateIssue(id, patch) {
  const current = db.prepare('SELECT * FROM issues WHERE id = ?').get(id);
  if (!current) return null;

  const fields = [];
  const values = [];
  for (const [k, v] of Object.entries(patch)) {
    if (!EDITABLE.includes(k)) continue;
    if (k === 'type' && !TYPES.includes(v)) continue;
    if (k === 'priority' && !PRIORITIES.includes(v)) continue;
    if (k === 'status' && !STATUSES.includes(v)) continue;
    fields.push(`${k} = ?`);
    values.push(v === null || v === undefined ? '' : String(v));
  }
  if (!fields.length) return getIssue(id);

  fields.push('updated_at = ?');
  values.push(now());

  if (patch.status && patch.status !== current.status) {
    fields.push('done_at = ?');
    values.push(patch.status === 'done' ? now() : null);
  }

  values.push(id);
  db.prepare(`UPDATE issues SET ${fields.join(', ')} WHERE id = ?`).run(...values);

  if (patch.status && patch.status !== current.status) {
    const label = { todo: '待处理', ai: 'AI 处理中', verify: '待我验证', done: '完成', later: '以后再说' };
    logEvent(id, `状态 ${label[current.status] ?? current.status} → ${label[patch.status] ?? patch.status}`);
  }
  return getIssue(id);
}

/**
 * Re-issue the key after the type changes. Only used right after AI structuring,
 * while the key has not had time to travel anywhere yet — a manual type edit
 * later keeps the original key, because by then it is an identity, not a label.
 */
export function rekeyIssue(id, newType) {
  if (!TYPES.includes(newType)) return getIssue(id);
  const current = db.prepare('SELECT key, type FROM issues WHERE id = ?').get(id);
  if (!current || current.type === newType) return getIssue(id);
  const key = nextKey(newType);
  db.prepare('UPDATE issues SET key = ?, type = ?, updated_at = ? WHERE id = ?').run(key, newType, now(), id);
  return getIssue(id);
}

export function getIssue(id) {
  const issue = db.prepare('SELECT * FROM issues WHERE id = ?').get(id);
  if (!issue) return null;
  return hydrate(issue);
}

function hydrate(issue) {
  return {
    ...issue,
    shots: db.prepare('SELECT file FROM shots WHERE issue_id = ? ORDER BY id').all(issue.id).map((r) => r.file),
    events: db.prepare('SELECT text, created_at FROM events WHERE issue_id = ? ORDER BY id DESC LIMIT 30').all(issue.id),
  };
}

export function listIssues() {
  return db.prepare('SELECT * FROM issues ORDER BY id DESC').all().map(hydrate);
}

export function deleteIssue(id) {
  db.prepare('DELETE FROM shots WHERE issue_id = ?').run(id);
  db.prepare('DELETE FROM events WHERE issue_id = ?').run(id);
  db.prepare('DELETE FROM issues WHERE id = ?').run(id);
}

export function addShot(issueId, file) {
  db.prepare('INSERT INTO shots(issue_id, file, created_at) VALUES(?, ?, ?)').run(issueId, file, now());
}

export function removeShot(issueId, file) {
  db.prepare('DELETE FROM shots WHERE issue_id = ? AND file = ?').run(issueId, file);
}
