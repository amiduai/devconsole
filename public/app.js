const $ = (sel) => document.querySelector(sel);

const TYPE_LABEL = { bug: 'Bug', feature: '新功能', opt: '优化', todo: '任务' };
const STATUS_LABEL = { todo: '待处理', ai: 'AI 处理中', verify: '待我验证', done: '完成', later: '以后再说' };

const state = { settings: {}, issues: [] };
const ui = { query: '', openId: null, showDone: false, drawerStamp: 0 };
let pendingShots = [];

/* ----------------------------------------------------------------- helpers */

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

async function api(path, options = {}) {
  const res = await fetch(path, {
    headers: options.body ? { 'Content-Type': 'application/json' } : {},
    ...options,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? `请求失败 ${res.status}`);
  return data;
}

let toastTimer;
function toast(message) {
  const el = $('#toast');
  el.textContent = message;
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 1900);
}

function ago(ts) {
  const diff = Date.now() - ts;
  if (diff < 60_000) return '刚刚';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  if (diff < 7 * 86_400_000) return `${Math.floor(diff / 86_400_000)} 天前`;
  return new Date(ts).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' });
}

/** Never throws. Returns whether the text actually made it to the clipboard. */
async function copy(text) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fall through to the legacy path */
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.cssText = 'position:fixed;top:0;opacity:0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

/** Last resort when the clipboard is unavailable: show it, pre-selected. */
function showPromptFallback(text) {
  const box = document.createElement('div');
  box.className = 'lightbox promptbox';
  box.innerHTML = `<div class="promptcard">
    <div class="hint">剪贴板不可用，⌘C 手动复制：</div>
    <textarea readonly></textarea>
    <button class="btn">关闭</button>
  </div>`;
  box.querySelector('textarea').value = text;
  box.addEventListener('click', (e) => {
    if (e.target === box || e.target.tagName === 'BUTTON') box.remove();
  });
  document.body.appendChild(box);
  const ta = box.querySelector('textarea');
  ta.focus();
  ta.select();
}

function filesToDataUrls(files) {
  return Promise.all(
    files.map(
      (file) =>
        new Promise((resolve) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result);
          reader.onerror = () => resolve(null);
          reader.readAsDataURL(file);
        }),
    ),
  ).then((list) => list.filter(Boolean));
}

function imagesFromPaste(event) {
  return [...(event.clipboardData?.items ?? [])]
    .filter((item) => item.kind === 'file' && item.type.startsWith('image/'))
    .map((item) => item.getAsFile())
    .filter(Boolean);
}

/* -------------------------------------------------------------------- data */

async function refresh() {
  const data = await api('/api/state');
  state.settings = data.settings;
  state.issues = data.issues;
  render();
}

async function patchIssue(id, patch) {
  const { issue } = await api(`/api/issues/${id}`, { method: 'PATCH', body: JSON.stringify(patch) });
  const index = state.issues.findIndex((i) => i.id === id);
  if (index !== -1) state.issues[index] = issue;
  return issue;
}

const currentIssue = () => state.issues.find((i) => i.id === ui.openId);

/* ------------------------------------------------------------------ render */

function shotThumb(src, removeAttrs) {
  return `<div class="shot"><img src="${esc(src)}" alt="" data-zoom="${esc(src)}">
    <button class="x" ${removeAttrs} title="移除">×</button></div>`;
}

function issueRow(issue) {
  const shots = issue.shots.length ? `<span class="tag shots">📎${issue.shots.length}</span>` : '';
  const spinner = issue.ai_state === 'pending' ? '<span class="spin" title="AI 整理中"></span>' : '';
  const priority = issue.status === 'done' ? '' : `<span class="tag ${issue.priority}">${issue.priority}</span>`;

  let actions = '';
  if (issue.status === 'verify') {
    actions = `<div class="actions">
      <button class="btn sm ok" data-act="pass" data-id="${issue.id}">通过</button>
      <button class="btn sm warn" data-act="reopen" data-id="${issue.id}">仍有问题</button>
    </div>`;
  } else if (issue.status === 'todo') {
    actions = `<div class="actions">
      <button class="btn sm ghost" data-act="handoff" data-id="${issue.id}">交给 AI</button>
    </div>`;
  }

  return `<div class="row ${issue.status === 'done' ? 'done' : ''}" data-open="${issue.id}">
    <span class="key">${esc(issue.key)}</span>
    <span class="title">${esc(issue.title)}</span>
    <span class="meta">${spinner}${shots}<span class="tag">${TYPE_LABEL[issue.type]}</span>${priority}</span>
    ${actions}
  </div>`;
}

function section(title, issues, { className = '', groupByPriority = false, empty = '' } = {}) {
  if (!issues.length && !empty) return '';
  let inner;
  if (!issues.length) {
    inner = `<div class="empty">${esc(empty)}</div>`;
  } else if (groupByPriority) {
    inner = ['P0', 'P1', 'P2']
      .map((p) => {
        const group = issues.filter((i) => i.priority === p);
        if (!group.length) return '';
        return `<div class="pgroup ${p}">${p}</div>${group.map(issueRow).join('')}`;
      })
      .join('');
  } else {
    inner = issues.map(issueRow).join('');
  }
  const count = issues.length ? `<span class="count">${issues.length}</span>` : '';
  return `<section class="section ${className}">
    <h2>${title}${count}</h2>
    <div class="rows">${inner}</div>
  </section>`;
}

function render() {
  $('#projName').textContent = state.settings.project_name ?? '';
  $('#projVer').textContent = state.settings.version ?? '';

  const by = (status) => state.issues.filter((i) => i.status === status);
  const verify = by('verify');

  const pill = $('#verifyPill');
  pill.classList.toggle('hidden', verify.length === 0);
  pill.innerHTML = `🧪 ${verify.length}<span class="pill-tail"> 个待我验证</span>`;

  if (ui.query.trim()) {
    const q = ui.query.trim().toLowerCase();
    const hits = state.issues.filter((i) =>
      [i.key, i.title, i.raw, i.actual, i.expect, i.note, i.env, i.repro, i.commit_sha]
        .join('\n')
        .toLowerCase()
        .includes(q),
    );
    $('#lists').innerHTML = section(`搜索 “${esc(ui.query.trim())}”`, hits, { empty: '没有匹配的工单' });
    return;
  }

  const done = state.issues.filter((i) => i.status === 'done').sort((a, b) => (b.done_at ?? 0) - (a.done_at ?? 0));
  const doneShown = ui.showDone ? done : done.slice(0, 3);

  $('#lists').innerHTML = [
    section('🧪 待我验证', verify, { className: 'verify' }),
    section('🔥 现在要处理', by('todo'), {
      groupByPriority: true,
      empty: state.issues.length ? '清空了。去测一轮小程序？' : '还没有工单。上面随便说一句就行。',
    }),
    section('⚙️ 交给 AI 了', by('ai')),
    section('💡 以后再说', by('later')),
    done.length
      ? `<section class="section">
          <h2>✅ 完成<span class="count">${done.length}</span></h2>
          <div class="rows">
            ${doneShown.map(issueRow).join('')}
            ${done.length > 3 ? `<button class="fold" data-act="toggle-done">${ui.showDone ? '收起' : `展开全部 ${done.length} 条`}</button>` : ''}
          </div>
        </section>`
      : '',
  ].join('');
}

/* ------------------------------------------------------------------ drawer */

function renderDrawer() {
  const issue = currentIssue();
  const drawer = $('#drawer');
  document.body.classList.toggle('locked', Boolean(issue));
  if (!issue) {
    drawer.classList.add('hidden');
    $('#scrim').classList.add('hidden');
    return;
  }

  const option = (value, label, selected) =>
    `<option value="${value}" ${value === selected ? 'selected' : ''}>${label}</option>`;

  const banner =
    issue.ai_state === 'pending'
      ? '<div class="banner info"><span>AI 正在整理这条描述…</span></div>'
      : issue.ai_state === 'error'
        ? `<div class="banner"><span>AI 整理失败：${esc(issue.ai_error)}</span>
             <button class="btn sm" data-act="reanalyze">重试</button></div>`
        : '';

  const handoff =
    issue.status === 'todo' || issue.status === 'later'
      ? '<button class="btn primary" data-act="handoff-open">交给 AI（复制 Prompt）</button>'
      : '<button class="btn" data-act="copy-prompt">复制 Prompt</button>';

  drawer.innerHTML = `
    <div class="d-head">
      <span class="key">${esc(issue.key)}</span>
      <span class="grow"></span>
      <span class="hint">${ago(issue.created_at)}创建</span>
      <button class="btn sm ghost" data-act="close">✕</button>
    </div>
    <div class="d-body">
      ${banner}

      <div class="field">
        <label>标题</label>
        <input class="title-input" data-f="title" value="${esc(issue.title)}">
      </div>

      <div class="selects">
        <div class="field"><label>类型</label><select data-f="type">
          ${Object.entries(TYPE_LABEL).map(([v, l]) => option(v, l, issue.type)).join('')}
        </select></div>
        <div class="field"><label>优先级</label><select data-f="priority">
          ${['P0', 'P1', 'P2'].map((v) => option(v, v, issue.priority)).join('')}
        </select></div>
        <div class="field"><label>状态</label><select data-f="status">
          ${Object.entries(STATUS_LABEL).map(([v, l]) => option(v, l, issue.status)).join('')}
        </select></div>
      </div>

      <div class="field"><label>环境</label>
        <input data-f="env" value="${esc(issue.env)}" placeholder="真机 / 微信开发者工具 / …"></div>

      <div class="field"><label>复现步骤（一行一步）</label>
        <textarea data-f="repro" rows="3">${esc(issue.repro)}</textarea></div>

      <div class="field"><label>实际表现</label>
        <textarea data-f="actual" rows="2">${esc(issue.actual)}</textarea></div>

      <div class="field"><label>预期行为</label>
        <textarea data-f="expect" rows="2">${esc(issue.expect)}</textarea></div>

      <div class="field"><label>补充 / 验证结论</label>
        <textarea data-f="note" rows="2" placeholder="验证时发现什么，写这里">${esc(issue.note)}</textarea></div>

      <div class="field"><label>关联 commit</label>
        <div class="commit-row">
          <input data-f="commit_sha" value="${esc(issue.commit_sha)}" placeholder="83ad21">
          <button class="btn" data-act="grab-head" title="读取项目当前 HEAD">取当前 HEAD</button>
        </div>
      </div>

      <div class="field">
        <label>截图（在这个面板里 ⌘V 可以继续贴）</label>
        <div class="d-shots">
          ${issue.shots.map((f) => shotThumb(`/shots/${f}`, `data-act="del-shot" data-file="${esc(f)}"`)).join('') || '<span class="hint">还没有截图</span>'}
        </div>
      </div>

      <div class="d-actions">
        ${handoff}
        ${issue.status === 'ai' ? '<button class="btn ok" data-act="to-verify">改完了，去验证</button>' : ''}
        ${issue.status === 'verify' ? '<button class="btn ok" data-act="pass-open">验证通过</button><button class="btn warn" data-act="reopen-open">仍有问题</button>' : ''}
        ${issue.status !== 'later' && issue.status !== 'done' ? '<button class="btn" data-act="later">以后再说</button>' : ''}
        <button class="btn" data-act="reanalyze">重新用 AI 整理</button>
        <button class="btn warn" data-act="delete">删除</button>
      </div>

      <div class="field">
        <label>记录</label>
        <div class="log">
          ${issue.events.map((e) => `<div><span class="t">${ago(e.created_at)}</span>${esc(e.text)}</div>`).join('')}
        </div>
      </div>
    </div>`;

  drawer.classList.remove('hidden');
  $('#scrim').classList.remove('hidden');
  ui.drawerStamp = issue.updated_at;
}

function openIssue(id) {
  ui.openId = id;
  renderDrawer();
}

function closeDrawer() {
  ui.openId = null;
  renderDrawer();
}

/* ----------------------------------------------------------------- actions */

/** Fetch the prompt and get it to the user one way or another. */
async function deliverPrompt(id) {
  const { text } = await api(`/api/issues/${id}/prompt`);
  const copied = await copy(text);
  if (!copied) showPromptFallback(text);
  return copied;
}

async function handoff(id) {
  // The status change must not depend on the clipboard succeeding.
  const copied = await deliverPrompt(id);
  const issue = state.issues.find((i) => i.id === id);
  if (issue && (issue.status === 'todo' || issue.status === 'later')) {
    await patchIssue(id, { status: 'ai' });
  }
  toast(copied ? 'Prompt 已复制，粘给 Claude / Codex' : '已交给 AI，Prompt 见弹窗');
  render();
  if (ui.openId === id) renderDrawer();
}

async function setStatus(id, status, extra = {}) {
  await patchIssue(id, { status, ...extra });
  render();
  if (ui.openId === id) renderDrawer();
}

/* ---------------------------------------------------------------- capture  */

function renderCaptureShots() {
  $('#captureShots').innerHTML = pendingShots
    .map((src, i) => shotThumb(src, `data-act="del-pending" data-index="${i}"`))
    .join('');
}

async function submitCapture() {
  const raw = $('#capture').value.trim();
  if (!raw && !pendingShots.length) return;

  const button = $('#btnCapture');
  button.disabled = true;
  try {
    await api('/api/issues', { method: 'POST', body: JSON.stringify({ raw, images: pendingShots }) });
    $('#capture').value = '';
    pendingShots = [];
    renderCaptureShots();
    await refresh();
    toast(raw ? '已记录，AI 正在整理' : '已记录');
  } catch (err) {
    toast(err.message);
  } finally {
    button.disabled = false;
    $('#capture').focus();
  }
}

/* ------------------------------------------------------------------ events */

$('#btnCapture').addEventListener('click', submitCapture);

$('#capture').addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
    e.preventDefault();
    submitCapture();
  }
});

$('#capture').addEventListener('paste', async (e) => {
  const files = imagesFromPaste(e);
  if (!files.length) return;
  e.preventDefault();
  pendingShots.push(...(await filesToDataUrls(files)));
  renderCaptureShots();
});

$('#drawer').addEventListener('paste', async (e) => {
  const issue = currentIssue();
  if (!issue) return;
  const files = imagesFromPaste(e);
  if (!files.length) return;
  e.preventDefault();
  const images = await filesToDataUrls(files);
  await patchIssue(issue.id, { images });
  renderDrawer();
  toast('截图已附加');
});

$('#search').addEventListener('input', (e) => {
  ui.query = e.target.value;
  render();
});

$('#verifyPill').addEventListener('click', () => {
  document.querySelector('.section.verify')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
});

$('#scrim').addEventListener('click', closeDrawer);

for (const id of ['#projName', '#projVer']) {
  const el = $(id);
  el.addEventListener('blur', () => {
    const key = id === '#projName' ? 'project_name' : 'version';
    const value = el.textContent.trim();
    if (value && value !== state.settings[key]) {
      api('/api/settings', { method: 'PATCH', body: JSON.stringify({ [key]: value }) }).then((d) => {
        state.settings = d.settings;
      });
    } else {
      el.textContent = state.settings[key] ?? '';
    }
  });
  el.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      el.blur();
    }
  });
}

document.addEventListener('click', async (e) => {
  const zoom = e.target.closest('[data-zoom]');
  if (zoom && e.target.tagName === 'IMG') {
    const box = document.createElement('div');
    box.className = 'lightbox';
    box.innerHTML = `<img src="${esc(zoom.dataset.zoom)}" alt="">`;
    box.addEventListener('click', () => box.remove());
    document.body.appendChild(box);
    return;
  }

  const actionEl = e.target.closest('[data-act]');
  if (actionEl) {
    const act = actionEl.dataset.act;
    const rowId = Number(actionEl.dataset.id);
    const open = currentIssue();

    try {
      if (act === 'del-pending') {
        pendingShots.splice(Number(actionEl.dataset.index), 1);
        renderCaptureShots();
      } else if (act === 'toggle-done') {
        ui.showDone = !ui.showDone;
        render();
      } else if (act === 'close') {
        closeDrawer();
      } else if (act === 'handoff') {
        await handoff(rowId);
      } else if (act === 'pass') {
        await setStatus(rowId, 'done');
        toast('👍 已完成');
      } else if (act === 'reopen') {
        await setStatus(rowId, 'todo');
        openIssue(rowId);
        $('#drawer').querySelector('[data-f="note"]')?.focus();
      } else if (open) {
        if (act === 'handoff-open') await handoff(open.id);
        else if (act === 'copy-prompt') {
          if (await deliverPrompt(open.id)) toast('Prompt 已复制');
        } else if (act === 'to-verify') await setStatus(open.id, 'verify');
        else if (act === 'pass-open') {
          await setStatus(open.id, 'done');
          closeDrawer();
          toast('👍 已完成');
        } else if (act === 'reopen-open') {
          await setStatus(open.id, 'todo');
          $('#drawer').querySelector('[data-f="note"]')?.focus();
        } else if (act === 'later') await setStatus(open.id, 'later');
        else if (act === 'reanalyze') {
          await api(`/api/issues/${open.id}/reanalyze`, { method: 'POST' });
          await refresh();
          renderDrawer();
        } else if (act === 'delete') {
          if (confirm(`删除 ${open.key}？不可恢复。`)) {
            await api(`/api/issues/${open.id}`, { method: 'DELETE' });
            closeDrawer();
            await refresh();
          }
        } else if (act === 'del-shot') {
          await api(`/api/issues/${open.id}/shot`, {
            method: 'DELETE',
            body: JSON.stringify({ file: actionEl.dataset.file }),
          });
          await refresh();
          renderDrawer();
        } else if (act === 'grab-head') {
          const head = await api('/api/git-head');
          const input = $('#drawer').querySelector('[data-f="commit_sha"]');
          input.value = head.sha;
          await patchIssue(open.id, { commit_sha: head.sha });
          toast(head.subject.slice(0, 40));
        }
      }
    } catch (err) {
      toast(err.message);
    }
    return;
  }

  const row = e.target.closest('[data-open]');
  if (row) openIssue(Number(row.dataset.open));
});

$('#drawer').addEventListener('change', async (e) => {
  const field = e.target.dataset.f;
  const issue = currentIssue();
  if (!field || !issue) return;
  try {
    await patchIssue(issue.id, { [field]: e.target.value });
    render();
    if (['status', 'type', 'priority'].includes(field)) renderDrawer();
  } catch (err) {
    toast(err.message);
  }
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    document.querySelector('.lightbox')?.remove();
    if (ui.openId) closeDrawer();
    return;
  }
  const typing = ['INPUT', 'TEXTAREA', 'SELECT'].includes(e.target.tagName) || e.target.isContentEditable;
  if (typing || e.metaKey || e.ctrlKey || e.altKey) return;

  if (e.key === '/') {
    e.preventDefault();
    $('#search').focus();
  } else if (e.key === 'n') {
    e.preventDefault();
    $('#capture').focus();
  }
});

/* ------------------------------------------------------------------- start */

/**
 * Redraw the open drawer only when its issue actually changed underneath us,
 * and never while the cursor is inside it — that would eat what is being typed.
 */
function syncDrawer() {
  if (!ui.openId) return;
  const issue = currentIssue();
  if (!issue) return closeDrawer();
  if (issue.updated_at === ui.drawerStamp) return;
  if ($('#drawer').contains(document.activeElement)) return;
  renderDrawer();
}

let tick = 0;
setInterval(() => {
  if (document.hidden) return;
  const busy = state.issues.some((i) => i.ai_state === 'pending');
  tick += 1;
  if (busy || tick % 5 === 0) refresh().then(syncDrawer).catch(() => {});
}, 3000);

// Coming back to the tab should show the truth immediately, not on the next tick.
window.addEventListener('focus', () => refresh().then(syncDrawer).catch(() => {}));
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) refresh().then(syncDrawer).catch(() => {});
});

refresh().catch((err) => toast(err.message));
