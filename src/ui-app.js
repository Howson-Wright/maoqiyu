import {
  App,
  applyDocumentTheme,
  applyHostFonts,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';

const app = new App({ name: 'DSH Console', version: '2.0.0' }, {});

const ICONS = {
  chevDown: `<svg class="ico ico-xs" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>`,
  folder: `<svg class="ico ico-sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>`,
  ungrouped: `<svg class="ico ico-sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><circle cx="12" cy="12" r="8" stroke-dasharray="3 3"/></svg>`,
  plus: `<svg class="ico ico-xs" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>`,
  back: `<svg class="ico ico-sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 18 9 12 15 6"/></svg>`,
  copy: `<svg class="ico ico-xs" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>`,
  check: `<svg class="ico ico-xs" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>`,
  stop: `<svg class="ico ico-xs" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="6" y="6" width="12" height="12" rx="2" fill="currentColor"/></svg>`,
  archive: `<svg class="ico ico-sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><polyline points="21 8 21 21 3 21 3 8"/><rect x="1" y="3" width="22" height="5"/><line x1="10" y1="12" x2="14" y2="12"/></svg>`,
  spark: `<svg class="ico ico-xs" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l1.9 5.6L19.5 10.5l-5.6 1.9L12 18l-1.9-5.6L4.5 10.5l5.6-1.9z"/></svg>`,
  send: `<svg class="ico ico-xs" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/></svg>`,
  brain: `<svg class="ico ico-sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 8v4l2.5 2.5"/></svg>`,
};

const state = {
  connected: false,
  hostCapabilities: {},
  snapshot: null,
  serverVersion: 0,
  modelCatalog: null,
  modelOverrides: {},
  selectedSessionId: null,
  sessionDetail: null,
  pane: 'list',          // narrow screen: list | chat
  filter: 'active',      // active | running | archived
  search: '',
  collapsedWorkspaces: new Set(),
  includeThinking: false,
  includeToolResults: false,
  sendMode: 'queue',
  selectedPreset: 'standard',
  newModalWsId: '',
  newModalModelKey: '',
  newModalEffort: '',
  showNewModal: false,
  showWsModal: false,
  toast: null,
  questionDrafts: {},
};

let toastTimer = null;
let pollTimer = null;
let pollInFlight = false;
let supportsLongPoll = true;
let longPollRunning = false;
let longPollGen = 0;
let lastRenderedSid = null;
let codeStore = [];

function applyHostTheme(ctx) {
  if (!ctx) return;
  if (ctx.theme) {
    applyDocumentTheme(ctx.theme);
    document.documentElement.setAttribute('data-theme', ctx.theme);
  }
  if (ctx.styles?.variables) {
    // Inherit ALL Antigravity native surfaces/text/borders/inverse/status tokens,
    // excluding only -info and -ring tokens so zero blue/purple accent leaks in.
    const safe = {};
    for (const [k, v] of Object.entries(ctx.styles.variables)) {
      if (!/-info$/i.test(k) && !/-ring-/i.test(k)) {
        safe[k] = v;
      }
    }
    applyHostStyleVariables(safe);
  }
  if (ctx.styles?.css?.fonts) {
    applyHostFonts(ctx.styles.css.fonts);
  }
}

function showToast(msg, kind = 'info') {
  state.toast = { msg, kind };
  const el = document.getElementById('toast');
  if (el) {
    el.className = `toast ${kind === 'danger' ? 'danger' : ''}`;
    el.textContent = msg;
  }
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    state.toast = null;
    if (el) { el.className = 'toast hidden'; el.textContent = ''; }
  }, 2600);
}

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function shortSid(sid) {
  return sid ? String(sid).replace(/^session-/, '').slice(0, 8) : '';
}

function relativeTime(ts) {
  if (!ts) return '';
  const diff = Math.max(0, Math.floor((Date.now() - Number(ts)) / 1000));
  if (diff < 60) return '刚刚';
  if (diff < 3600) return `${Math.floor(diff / 60)}m`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h`;
  return `${Math.floor(diff / 86400)}d`;
}

function renderInlineMd(escapedLine) {
  return escapedLine
    .replace(/`([^`\n]+)`/g, '<code class="inline-code">$1</code>')
    .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>');
}

function renderMarkdown(raw) {
  const text = String(raw ?? '').replace(/\r\n/g, '\n');
  const blocks = text.split(/```([a-zA-Z0-9_+-]*)\n?([\s\S]*?)```/g);
  const out = [];

  for (let i = 0; i < blocks.length; i++) {
    if (i % 3 === 1) {
      const lang = blocks[i] || 'code';
      const code = (blocks[i + 1] || '').replace(/\n$/, '');
      const idx = codeStore.length;
      codeStore.push(code);
      out.push(`
        <div class="code-card">
          <div class="code-head">
            <span>${esc(lang)}</span>
            <button type="button" class="btn" style="height:22px;padding:0 6px;font-size:11px" data-copy-code="${idx}">${ICONS.copy}<span>复制</span></button>
          </div>
          <pre><code>${esc(code)}</code></pre>
        </div>
      `);
      i++;
      continue;
    }

    const lines = blocks[i].split('\n');
    let listTag = null;
    let para = [];
    let tableRows = [];

    const flushPara = () => {
      if (para.length) {
        out.push(`<p>${para.map((l) => renderInlineMd(esc(l))).join('<br>')}</p>`);
        para = [];
      }
    };
    const closeList = () => {
      if (listTag) { out.push(`</${listTag}>`); listTag = null; }
    };
    const flushTable = () => {
      if (tableRows.length >= 2) {
        const splitRow = (r) => r.replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
        const head = splitRow(tableRows[0]);
        const isSep = /^[\s|:-]+$/.test(tableRows[1]);
        const bodyRows = (isSep ? tableRows.slice(2) : tableRows.slice(1)).map(splitRow);
        out.push(
          `<div class="tbl-wrap"><table><thead><tr>${head.map((c) => `<th>${renderInlineMd(esc(c))}</th>`).join('')}</tr></thead>`
          + `<tbody>${bodyRows.map((r) => `<tr>${r.map((c) => `<td>${renderInlineMd(esc(c))}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`,
        );
      } else if (tableRows.length === 1) {
        para.push(tableRows[0]);
        flushPara();
      }
      tableRows = [];
    };

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) { flushPara(); closeList(); flushTable(); continue; }
      if (trimmed.startsWith('|') && trimmed.endsWith('|') && trimmed.length > 2) {
        flushPara(); closeList(); tableRows.push(trimmed); continue;
      }
      flushTable();
      const h = trimmed.match(/^(#{1,3})\s+(.+)$/);
      if (h) { flushPara(); closeList(); out.push(`<h${h[1].length}>${renderInlineMd(esc(h[2]))}</h${h[1].length}>`); continue; }
      if (trimmed.startsWith('> ')) { flushPara(); closeList(); out.push(`<blockquote>${renderInlineMd(esc(trimmed.slice(2)))}</blockquote>`); continue; }
      const uli = trimmed.match(/^[-*•]\s+(.+)$/);
      if (uli) {
        flushPara();
        if (listTag !== 'ul') { closeList(); out.push('<ul>'); listTag = 'ul'; }
        out.push(`<li>${renderInlineMd(esc(uli[1]))}</li>`);
        continue;
      }
      const oli = trimmed.match(/^\d+\.\s+(.+)$/);
      if (oli) {
        flushPara();
        if (listTag !== 'ol') { closeList(); out.push('<ol>'); listTag = 'ol'; }
        out.push(`<li>${renderInlineMd(esc(oli[1]))}</li>`);
        continue;
      }
      closeList();
      para.push(line);
    }
    flushPara(); closeList(); flushTable();
  }
  return out.join('');
}

async function copyText(str) {
  try {
    await navigator.clipboard.writeText(str);
    return true;
  } catch {
    const ta = document.createElement('textarea');
    ta.value = str;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); return true; } catch { return false; } finally { ta.remove(); }
  }
}

async function callTool(name, args = {}) {
  const res = await app.callServerTool({ name, arguments: args });
  if (res?.isError) throw new Error(res?.content?.[0]?.text || '调用失败');
  return res?.structuredContent ?? res;
}

// ── Workspace & Model Helpers ────────────────────────────────────────────

/** Resolve the authoritative workspace object for any session (using both workspaceId and ws.sessionIds). */
function resolveWorkspaceForSession(sess) {
  const workspaces = state.snapshot?.workspaces || [];
  if (sess?.workspaceId) {
    const byId = workspaces.find((w) => w.workspaceId === sess.workspaceId);
    if (byId) return byId;
  }
  if (sess?.sessionId) {
    const byMember = workspaces.find((w) => Array.isArray(w.sessionIds) && w.sessionIds.includes(sess.sessionId));
    if (byMember) return byMember;
  }
  return null;
}

function parseModelSelection(sess) {
  if (sess && state.modelOverrides[sess.sessionId]) return state.modelOverrides[sess.sessionId];
  if (sess?.modelSelection?.provider && sess?.modelSelection?.model) return sess.modelSelection;
  if (sess?.model && typeof sess.model === 'string') {
    const m = sess.model.match(/^([^/]+)\/([^\s(]+)(?:\s*\(([^)]+)\))?$/);
    if (m) return { provider: m[1], model: m[2], reasoningEffort: m[3] || null };
  }
  const def = state.modelCatalog?.default || state.snapshot?.status?.defaultModel || null;
  if (def?.provider && def?.model) {
    return { provider: def.provider, model: def.model, reasoningEffort: def.reasoningEffort || null };
  }
  return null;
}

function findModelInfo(provider, modelId) {
  for (const g of state.modelCatalog?.groups || []) {
    if (provider && g.id !== provider) continue;
    for (const m of g.models || []) {
      if (m.id === modelId) return { group: g, model: m };
    }
  }
  return null;
}

function populateModelSelect(selectEl, selectedKey) {
  const groups = state.modelCatalog?.groups || [];
  if (!groups.length) {
    selectEl.innerHTML = `<option value="">默认模型</option>`;
    return;
  }
  const opts = [];
  let matched = false;
  for (const g of groups) {
    const models = g.models || [];
    if (!models.length) continue;
    const inner = models.map((m) => {
      const key = `${g.id}::${m.id}`;
      if (key === selectedKey) matched = true;
      return `<option value="${esc(key)}">${esc(m.name && m.name !== m.id ? m.name : m.id)}</option>`;
    }).join('');
    opts.push(`<optgroup label="${esc(g.name || g.id)}">${inner}</optgroup>`);
  }
  selectEl.innerHTML = opts.join('');
  if (matched) selectEl.value = selectedKey;
}

function renderEffortButtons(containerEl, provider, modelId, currentEffort, attrName) {
  const info = findModelInfo(provider, modelId);
  const efforts = info?.model?.reasoning?.efforts || [];
  if (!efforts.length) {
    containerEl.innerHTML = '';
    containerEl.className = 'seg-inline hidden';
    return;
  }
  containerEl.className = 'seg-inline';
  const activeId = currentEffort || info?.model?.reasoning?.defaultEffort || efforts[0].id;
  containerEl.innerHTML = efforts.map((ef) => `
    <button type="button"
      class="seg-opt ${ef.id === activeId ? 'active' : ''}"
      ${attrName}="${esc(ef.id)}"
      title="${esc(ef.description || ef.name || ef.id)}">${esc(ef.name || ef.id)}</button>
  `).join('');
}

async function fetchModelCatalog() {
  try {
    const cat = await callTool('dsh_catalog', { kind: 'models' });
    if (cat && Array.isArray(cat.groups)) {
      state.modelCatalog = cat;
      if (!state.newModalModelKey && cat.default?.provider && cat.default?.model) {
        state.newModalModelKey = `${cat.default.provider}::${cat.default.model}`;
        state.newModalEffort = cat.default.reasoningEffort || '';
      }
      renderComposerModels();
      renderNewModal();
    }
  } catch {}
}

function renderComposerModels() {
  const selEl = document.getElementById('composer-model');
  const effEl = document.getElementById('composer-efforts');
  if (!selEl || !effEl) return;
  const sess = (state.snapshot?.sessions || []).find((s) => s.sessionId === state.selectedSessionId);
  const cur = parseModelSelection(sess);
  populateModelSelect(selEl, cur ? `${cur.provider}::${cur.model}` : '');
  if (cur) renderEffortButtons(effEl, cur.provider, cur.model, cur.reasoningEffort, 'data-set-effort');
  else { effEl.className = 'seg-inline hidden'; effEl.innerHTML = ''; }
}

async function switchSessionModel(sessionId, provider, model, reasoningEffort) {
  if (!sessionId || !provider || !model) return;
  const info = findModelInfo(provider, model);
  const efforts = info?.model?.reasoning?.efforts || [];
  let effort = reasoningEffort;
  if (efforts.length && (!effort || !efforts.some((e) => e.id === effort))) {
    effort = info?.model?.reasoning?.defaultEffort || efforts[0].id;
  }
  state.modelOverrides[sessionId] = { provider, model, reasoningEffort: effort || null };
  renderComposerModels();
  try {
    const args = { sessionId, action: 'use_model', provider, model };
    if (effort) args.reasoningEffort = effort;
    await callTool('dsh_session_action', args);
    showToast(`已切换：${info?.model?.name || model}${effort ? ` · ${effort}` : ''}`);
    await refreshSnapshot({ quiet: true });
  } catch (err) {
    delete state.modelOverrides[sessionId];
    renderComposerModels();
    showToast(`切换失败: ${err.message}`, 'danger');
  }
}

// ── Event-Driven Long-Poll + Fallback Sync ───────────────────────────────

async function refreshSnapshot({ quiet = false, forceRefresh = false } = {}) {
  if (pollInFlight) return;
  pollInFlight = true;
  const spin = document.getElementById('ico-refresh');
  if (!quiet && spin) spin.classList.add('spinning');
  try {
    const snap = await callTool('app_snapshot', forceRefresh ? { forceRefresh: true } : {});
    applySnapshot(snap);
    if (snap?.status?.online && !state.modelCatalog) fetchModelCatalog();
    if (state.selectedSessionId && snap?.status?.online) {
      await refreshSelectedDetail({ quiet: true });
    }
  } catch (err) {
    if (!quiet) showToast(err.message, 'danger');
  } finally {
    if (spin) spin.classList.remove('spinning');
    pollInFlight = false;
    if (supportsLongPoll) ensureEventLoop();
    else scheduleFallbackPoll();
  }
}

async function refreshSelectedDetail({ quiet = false } = {}) {
  const sid = state.selectedSessionId;
  if (!sid || !state.snapshot?.status?.online) return;
  try {
    const detail = await callTool('app_session_detail', {
      sessionId: sid,
      includeThinking: state.includeThinking,
      includeToolResults: state.includeToolResults,
      limit: 120,
    });
    if (state.selectedSessionId === sid) {
      if (typeof detail?.version === 'number') {
        state.serverVersion = Math.max(state.serverVersion, detail.version);
      }
      state.sessionDetail = detail;
      renderDetailPane();
    }
  } catch (err) {
    if (!quiet) showToast(err.message, 'danger');
  }
}

function applySnapshot(snap) {
  if (!snap || typeof snap !== 'object') return;
  if (typeof snap.version === 'number') {
    state.serverVersion = Math.max(state.serverVersion, snap.version);
  }
  state.snapshot = snap;
  if (snap.focusSessionId) {
    state.selectedSessionId = snap.focusSessionId;
    state.pane = 'chat';
  } else if (!state.selectedSessionId && Array.isArray(snap.sessions) && snap.sessions.length > 0) {
    const first = snap.sessions.find((s) => !s.archived) || snap.sessions[0];
    state.selectedSessionId = first.sessionId;
  }
  renderAll();
}

function scheduleFallbackPoll() {
  if (pollTimer) clearTimeout(pollTimer);
  if (document.hidden || supportsLongPoll) return;
  const online = Boolean(state.snapshot?.status?.online);
  const running = (state.snapshot?.status?.counts?.running || 0) > 0;
  const pending = (state.snapshot?.pending?.approvals?.length || 0)
    + (state.snapshot?.pending?.questions?.length || 0) > 0;
  pollTimer = setTimeout(() => refreshSnapshot({ quiet: true }), !online ? 5000 : ((running || pending) ? 1800 : 4500));
}

function ensureEventLoop() {
  if (!state.connected || !supportsLongPoll || document.hidden || longPollRunning) return;
  runEventLoop(++longPollGen);
}

async function runEventLoop(gen) {
  longPollRunning = true;
  let consecutiveErrors = 0;
  try {
    while (gen === longPollGen && state.connected && supportsLongPoll && !document.hidden) {
      const watchSid = state.selectedSessionId || undefined;
      try {
        const res = await callTool('app_wait_update', {
          sinceVersion: state.serverVersion,
          ...(watchSid ? { sessionId: watchSid } : {}),
          includeThinking: state.includeThinking,
          includeToolResults: state.includeToolResults,
          limit: 120,
          timeoutMs: 18000,
        });
        consecutiveErrors = 0;
        if (gen !== longPollGen) break;
        if (typeof res?.version === 'number') {
          state.serverVersion = Math.max(state.serverVersion, res.version);
        }
        if (res?.changed) {
          if (res.snapshot) {
            applySnapshot(res.snapshot);
            if (res.snapshot?.status?.online && !state.modelCatalog) fetchModelCatalog();
          }
          if (res.detail && res.detail.sessionId === state.selectedSessionId) {
            state.sessionDetail = res.detail;
            renderDetailPane();
          }
        }
      } catch (err) {
        const msg = String(err?.message || '');
        if (/not found|unknown tool|app_wait_update/i.test(msg)) {
          // Graceful fallback if connected to an older MCP server process before restart
          supportsLongPoll = false;
          scheduleFallbackPoll();
          break;
        }
        consecutiveErrors += 1;
        await new Promise((r) => setTimeout(r, Math.min(5000, 600 * consecutiveErrors)));
      }
    }
  } finally {
    if (gen === longPollGen) longPollRunning = false;
  }
}

// ── Renderers ────────────────────────────────────────────────────────────

function renderFooterStatus() {
  const status = state.snapshot?.status;
  const dot = document.getElementById('status-dot');
  const label = document.getElementById('host-label');
  const footer = document.getElementById('sb-footer');
  if (!status) {
    dot.className = 'dot warn';
    label.textContent = '连接中…';
    return;
  }
  if (status.online) {
    dot.className = status.wsState === 'connected' ? 'dot ok' : 'dot warn';
    const hostShort = status.baseUrl.replace(/^https?:\/\//, '');
    const gen = status.capabilities?.multiRootWorkspace ? '0.4+' : '0.3+';
    label.textContent = `${hostShort} · ${gen}`;
    const def = status.defaultModel ? `${status.defaultModel.model} (${status.defaultModel.reasoningEffort || '-'})` : '-';
    footer.title = `DSH Host 在线 · 默认模型 ${def} · 权限 ${status.defaultPermission || '-'}`;
  } else {
    dot.className = 'dot danger';
    label.textContent = 'DSH 未连接';
    footer.title = status.error || '请启动 DeepSeek Harness Desktop';
  }
}

function renderWorkspaceTree() {
  const treeEl = document.getElementById('ws-tree');
  const status = state.snapshot?.status;
  const allSessions = state.snapshot?.sessions || [];
  const workspaces = state.snapshot?.workspaces || [];

  document.getElementById('cnt-active').textContent = String(allSessions.filter((s) => !s.archived).length);
  document.getElementById('cnt-running').textContent = String(allSessions.filter((s) => s.running).length);
  document.getElementById('cnt-archived').textContent = String(allSessions.filter((s) => s.archived).length);

  if (!status?.online) {
    treeEl.innerHTML = `
      <div class="empty-center">
        <div class="empty-title">DSH 未运行</div>
        <p class="empty-desc">打开 DeepSeek Harness Desktop 并确认启用 <code>maoqiyu-bridge</code>（或兼容的 <code>dshctl-bridge</code>），此处会自动连接。</p>
        <button class="btn outline" id="btn-retry-conn">重新检测</button>
      </div>
    `;
    return;
  }

  const q = state.search.trim().toLowerCase();
  const filtered = allSessions.filter((s) => {
    if (state.filter === 'active' && s.archived) return false;
    if (state.filter === 'running' && !s.running) return false;
    if (state.filter === 'archived' && !s.archived) return false;
    if (q) {
      const ws = resolveWorkspaceForSession(s);
      const hay = `${s.title} ${s.sessionId} ${ws?.title || ''} ${ws?.path || ''} ${s.cwd || ''} ${s.mode || ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  // Bucket sessions strictly under their registered Workspace (always keeping registered workspaces visible!)
  const buckets = new Map();
  for (const ws of workspaces) {
    buckets.set(ws.workspaceId, { ws, sessions: [] });
  }
  const ungrouped = [];

  for (const s of filtered) {
    const ws = resolveWorkspaceForSession(s);
    if (ws && buckets.has(ws.workspaceId)) {
      buckets.get(ws.workspaceId).sessions.push(s);
    } else {
      ungrouped.push(s);
    }
  }

  const renderSessionRow = (s) => {
    const selected = s.sessionId === state.selectedSessionId;
    const hasPending = (s.pendingApprovals || 0) + (s.pendingQuestions || 0) > 0;
    const dotCls = hasPending ? 'warn pulse' : (s.running ? 'ok pulse' : 'idle');
    const showMode = s.mode && s.mode !== 'standard';
    return `
      <div class="sess-row ${selected ? 'selected' : ''}" data-select-session="${esc(s.sessionId)}" title="${esc(s.title)}\n${esc(s.cwd || '')}">
        <span class="dot ${dotCls}"></span>
        <span class="sess-title">${esc(s.title)}</span>
        ${showMode ? `<span class="sess-mode-dot">${esc(s.mode)}</span>` : ''}
        <span class="sess-time">${esc(relativeTime(s.updatedAt))}</span>
      </div>
    `;
  };

  const html = [];
  for (const { ws, sessions } of buckets.values()) {
    // When searching or filtering running/archived, hide empty workspaces
    if ((q || state.filter !== 'active') && sessions.length === 0) continue;
    const collapsed = !q && state.collapsedWorkspaces.has(ws.workspaceId);
    const dirsTip = (ws.directories && ws.directories.length > 1)
      ? `${ws.path} (+${ws.directories.length - 1} 目录)`
      : (ws.path || '');
    html.push(`
      <div class="ws-group ${collapsed ? 'collapsed' : ''}">
        <div class="ws-row" data-toggle-ws="${esc(ws.workspaceId)}" title="${esc(dirsTip)}">
          <span class="ws-chev">${ICONS.chevDown}</span>
          ${ICONS.folder}
          <span class="ws-name">${esc(ws.title)}</span>
          <span class="ws-cnt">${sessions.length}</span>
          <button type="button" class="ws-add-btn" data-new-in-ws="${esc(ws.workspaceId)}" title="在 ${esc(ws.title)} 中新建会话">${ICONS.plus}</button>
        </div>
        <div class="ws-children">
          ${sessions.length ? sessions.map(renderSessionRow).join('') : `<div class="ws-empty-row">暂无活跃会话</div>`}
        </div>
      </div>
    `);
  }

  if (ungrouped.length > 0) {
    const collapsed = !q && state.collapsedWorkspaces.has('__ungrouped__');
    html.push(`
      <div class="ws-group ${collapsed ? 'collapsed' : ''}">
        <div class="ws-row" data-toggle-ws="__ungrouped__" title="未归属任何已注册工作区的会话">
          <span class="ws-chev">${ICONS.chevDown}</span>
          ${ICONS.ungrouped}
          <span class="ws-name">未分组</span>
          <span class="ws-cnt">${ungrouped.length}</span>
        </div>
        <div class="ws-children">${ungrouped.map(renderSessionRow).join('')}</div>
      </div>
    `);
  }

  if (html.length === 0) {
    treeEl.innerHTML = `<div class="empty-center"><p class="empty-desc">没有匹配的会话</p></div>`;
    return;
  }
  treeEl.innerHTML = html.join('');
}

function renderPendingStrip() {
  const container = document.getElementById('pending-strip');
  const approvals = state.snapshot?.pending?.approvals || [];
  const questions = state.snapshot?.pending?.questions || [];
  const sessionsById = new Map((state.snapshot?.sessions || []).map((s) => [s.sessionId, s]));

  if (approvals.length === 0 && questions.length === 0) {
    container.innerHTML = '';
    container.className = 'pending-strip hidden';
    return;
  }

  container.className = 'pending-strip';
  const cards = [];

  for (const a of approvals) {
    const sess = sessionsById.get(a.sessionId);
    const ws = resolveWorkspaceForSession(sess);
    cards.push(`
      <div class="ic-card">
        <div class="ic-head">
          <span class="ic-pill danger">需要审批</span>
          ${ws ? `<span class="muted">${esc(ws.title)} /</span>` : ''}
          <strong style="cursor:pointer" data-select-session="${esc(a.sessionId)}">${esc(sess?.title || shortSid(a.sessionId))}</strong>
        </div>
        <div style="font-size:12.5px">工具：<code class="mono">${esc(a.toolName || 'unknown')}</code></div>
        ${a.reason ? `<div class="muted" style="font-size:12px;margin-top:4px">${esc(a.reason)}</div>` : ''}
        <div class="ic-actions">
          <button class="btn solid" data-approve="${esc(a.eventId)}" data-sid="${esc(a.sessionId)}">批准一次</button>
          <button class="btn danger" data-reject="${esc(a.eventId)}" data-sid="${esc(a.sessionId)}">拒绝</button>
        </div>
      </div>
    `);
  }

  for (const qGroup of questions) {
    const sess = sessionsById.get(qGroup.sessionId);
    const ws = resolveWorkspaceForSession(sess);
    const keyPrefix = qGroup.eventId || qGroup.callId || 'q';
    const items = Array.isArray(qGroup.questions) ? qGroup.questions : [];
    const firstIntent = items[0]?.intent?.kind;
    const tagLabel = firstIntent === 'plan-review' ? 'Plan 方案评审' : (firstIntent === 'approval' ? '权限确认' : '等待回答');

    const qHtml = items.map((q) => {
      const dKey = `${keyPrefix}:${q.id}`;
      if (!state.questionDrafts[dKey]) state.questionDrafts[dKey] = { selected: new Set(), custom: '' };
      const draft = state.questionDrafts[dKey];
      const opts = Array.isArray(q.options) ? q.options : [];
      const optHtml = opts.map((opt) => {
        const checked = draft.selected.has(opt.label);
        return `
          <button type="button" class="opt-chip ${checked ? 'selected' : ''}"
            data-q-toggle="${esc(dKey)}" data-q-multi="${q.multiSelect ? '1' : '0'}" data-q-label="${esc(opt.label)}">
            <span>${esc(opt.label)}</span>
            ${opt.description ? `<small>${esc(opt.description)}</small>` : ''}
          </button>
        `;
      }).join('');
      const allowCustom = q.intent?.kind !== 'approval';
      return `
        <div class="q-item">
          <div class="q-prompt">${esc(q.question)}</div>
          ${q.detail ? `<details class="q-detail" ${firstIntent === 'plan-review' ? 'open' : ''}><summary>查看详情</summary><div class="q-detail-body prose">${renderMarkdown(q.detail)}</div></details>` : ''}
          ${optHtml ? `<div class="opt-list">${optHtml}</div>` : ''}
          ${allowCustom ? `<input class="f-input" type="text" placeholder="或输入自定义回答…" value="${esc(draft.custom)}" data-q-custom="${esc(dKey)}" />` : ''}
        </div>
      `;
    }).join('');

    cards.push(`
      <div class="ic-card">
        <div class="ic-head">
          <span class="ic-pill warn">${esc(tagLabel)}</span>
          ${ws ? `<span class="muted">${esc(ws.title)} /</span>` : ''}
          <strong style="cursor:pointer" data-select-session="${esc(qGroup.sessionId)}">${esc(sess?.title || shortSid(qGroup.sessionId))}</strong>
        </div>
        ${qHtml}
        <div class="ic-actions">
          <button class="btn solid" data-submit-question="${esc(keyPrefix)}" data-sid="${esc(qGroup.sessionId)}" data-eid="${esc(qGroup.eventId || '')}" data-cid="${esc(qGroup.callId || '')}">提交回答</button>
        </div>
      </div>
    `);
  }

  container.innerHTML = `<div class="pending-inner">${cards.join('')}</div>`;
}

function clusterTimeline(entries) {
  const blocks = [];
  let buf = [];
  const flush = () => { if (buf.length) { blocks.push({ kind: 'tools', items: buf }); buf = []; } };
  for (const e of entries) {
    if (e.role === 'tool_call' || e.role === 'tool_result' || e.role === 'approval_asked' || e.role === 'approval_decided') {
      buf.push(e);
    } else {
      flush();
      blocks.push({ kind: 'entry', entry: e });
    }
  }
  flush();
  return blocks;
}

function renderDetailPane() {
  const headerEl = document.getElementById('conv-header');
  const feedEl = document.getElementById('detail-feed');
  const composerEl = document.getElementById('composer-bar');

  const sid = state.selectedSessionId;
  const sess = (state.snapshot?.sessions || []).find((s) => s.sessionId === sid);

  if (!state.snapshot?.status?.online || !sid || !sess) {
    headerEl.innerHTML = `<button class="btn icon mobile-back" id="btn-back-list">${ICONS.back}</button><span class="muted" style="font-size:12.5px">DeepSeek Harness</span>`;
    feedEl.innerHTML = `
      <div class="empty-center">
        <div class="empty-title">${state.snapshot?.status?.online ? '选择一个会话开始' : '等待连接 DeepSeek Harness'}</div>
        <p class="empty-desc">${state.snapshot?.status?.online ? '左侧按工作区组织了全部 DSH 会话，点击任意工作区旁的 + 可直接在该工作区新建会话。' : '启动 DeepSeek Harness Desktop 并确保启用 maoqiyu-bridge（或兼容的 dshctl-bridge）桥接插件后会自动连上。'}</p>
        ${!state.snapshot?.status?.online ? `<button class="btn outline" id="btn-retry-conn">重新检测连接</button>` : ''}
      </div>
    `;
    composerEl.className = 'composer-wrap hidden';
    return;
  }

  composerEl.className = 'composer-wrap';
  renderComposerModels();

  const ws = resolveWorkspaceForSession(sess);
  const canContext = Boolean(state.hostCapabilities?.updateModelContext);
  const canMessage = Boolean(state.hostCapabilities?.message);

  headerEl.innerHTML = `
    <button class="btn icon mobile-back" id="btn-back-list" title="返回工作区列表">${ICONS.back}</button>
    <div class="crumb">
      <span class="ws-chip" title="${esc(ws?.path || sess.cwd || '未分组')}">
        ${ws ? ICONS.folder : ICONS.ungrouped}
        <span>${esc(ws?.title || '未分组')}</span>
      </span>
      <span class="crumb-sep">/</span>
      <span class="conv-title" title="${esc(sess.title)}">${esc(sess.title)}</span>
    </div>
    <div class="conv-actions">
      ${sess.running ? `<button class="btn danger" data-ctl="cancel">${ICONS.stop}<span>停止</span></button>` : ''}
      <button class="btn ${state.includeThinking ? 'active-toggle' : ''}" id="btn-toggle-thinking" title="切换显示思考与工具详情">${ICONS.brain}</button>
      <button class="btn" data-ctl="plan_on" title="进入 Plan 模式">/plan</button>
      <button class="btn" data-ctl="compact" title="压缩上下文">/compact</button>
      <button class="btn icon" data-copy-sid="${esc(sess.sessionId)}" title="复制完整 sessionId (${esc(shortSid(sess.sessionId))})">${ICONS.copy}</button>
      <button class="btn icon" data-ctl="${sess.archived ? 'unarchive' : 'archive'}" title="${sess.archived ? '取消归档' : '归档会话'}">${ICONS.archive}</button>
      ${canContext ? `<button class="btn outline" id="btn-attach-ctx" title="将该会话摘要注入 AGY 下一条消息">${ICONS.spark}<span>带入 AGY</span></button>` : ''}
      ${canMessage ? `<button class="btn" id="btn-ask-agy" title="让当前 AGY 审查该会话结果">${ICONS.send}<span>审查</span></button>` : ''}
    </div>
  `;

  const entries = state.sessionDetail?.sessionId === sid
    ? (state.sessionDetail?.history?.entries || [])
    : null;

  if (entries === null) {
    feedEl.innerHTML = `<div class="empty-center"><p class="empty-desc">加载会话记录中…</p></div>`;
    return;
  }

  codeStore = [];
  const jobs = state.sessionDetail?.jobs || [];
  const parts = [];

  if (jobs.length > 0) {
    parts.push(`
      <div class="jobs-row">
        <span class="dot ok pulse"></span>
        <strong>后台任务 (${jobs.length})</strong>
        ${jobs.map((j) => `<span class="tc-badge">${esc(j.command || j.description || j.jobId || '?')}</span>`).join('')}
      </div>
    `);
  }

  if (entries.length === 0) {
    parts.push(`
      <div class="empty-center">
        <div class="empty-title">${esc(ws?.title || '未分组')} · 空白会话</div>
        <p class="empty-desc mono" style="font-size:11.5px">${esc(sess.cwd || ws?.path || '')}</p>
        <p class="empty-desc">在下方输入框发送第一条任务指令即可开始。</p>
      </div>
    `);
  } else {
    for (const blk of clusterTimeline(entries)) {
      if (blk.kind === 'tools') {
        const calls = blk.items.filter((x) => x.role === 'tool_call');
        const hasErr = blk.items.some((x) => x.role === 'tool_result' && x.isError);
        const names = [...new Set(calls.map((c) => c.toolName).filter(Boolean))];
        const label = calls.length > 0
          ? `已执行 ${calls.length} 项工具调用${names.length ? ` · ${names.slice(0, 4).join(', ')}${names.length > 4 ? ' …' : ''}` : ''}`
          : `${blk.items.length} 条系统记录`;
        const rows = blk.items.map((t) => {
          if (t.role === 'tool_call') {
            return `<div class="tc-row"><span class="tc-badge">${esc(t.toolName)}</span><span class="tc-args">${esc(t.argumentsPreview || '')}</span></div>`;
          }
          if (t.role === 'tool_result') {
            return `<div class="tc-row ${t.isError ? 'err' : ''}"><span class="tc-badge">${t.isError ? '错误' : '结果'}</span><span class="tc-args">${esc(t.detail || '')}</span></div>`;
          }
          return `<div class="tc-row"><span class="tc-badge">审批</span><span class="tc-args">${esc(t.toolName || t.id || '')} ${esc(t.outcome || t.reason || '')}</span></div>`;
        }).join('');
        parts.push(`
          <details class="quiet-fold" ${hasErr ? 'open' : ''}>
            <summary><span class="dot ${hasErr ? 'danger' : 'ok'}"></span><span>${esc(label)}</span></summary>
            <div class="quiet-fold-body">${rows}</div>
          </details>
        `);
        continue;
      }

      const e = blk.entry;
      if (e.role === 'user') {
        parts.push(`<div class="msg-user"><div class="prose">${renderMarkdown(e.text)}</div></div>`);
      } else if (e.role === 'assistant') {
        parts.push(`
          <div class="msg-assistant">
            ${e.thinking ? `<details class="quiet-fold"><summary><span>思考过程</span></summary><div class="quiet-fold-body"><div class="thinking-text">${esc(e.thinking)}</div></div></details>` : ''}
            ${e.text ? `<div class="prose">${renderMarkdown(e.text)}</div>` : ''}
          </div>
        `);
      } else if (e.role === 'turn_end' && e.reason === 'error') {
        parts.push(`<div class="turn-sep err">轮次中断 · ${esc(e.error || e.reason)}</div>`);
      }
    }
  }

  const liveAssistant = state.sessionDetail?.sessionId === sid
    ? (state.sessionDetail?.liveAssistant || null)
    : null;

  if (liveAssistant && liveAssistant.streaming) {
    const liveToolsHtml = Array.isArray(liveAssistant.tools) && liveAssistant.tools.length > 0
      ? `<div class="live-tools-row"><span class="dot ok pulse"></span><span>调用中</span>${liveAssistant.tools.map((t) => `<span class="tc-badge">${esc(t.name)}</span>`).join('')}</div>`
      : '';
    parts.push(`
      <div class="msg-assistant">
        ${liveAssistant.thinking ? `<details class="quiet-fold" open><summary><span class="dot ok pulse"></span><span>实时思考中…</span></summary><div class="quiet-fold-body"><div class="thinking-text">${esc(liveAssistant.thinking)}</div></div></details>` : (liveAssistant.hasThinking && !liveAssistant.text ? `<div class="running-note"><span class="dot ok pulse"></span><span>正在深度思考…</span></div>` : '')}
        ${liveAssistant.text ? `<div class="prose">${renderMarkdown(liveAssistant.text)}<span class="stream-caret"></span></div>` : ''}
        ${liveToolsHtml}
      </div>
    `);
  } else if (sess.running) {
    parts.push(`<div class="running-note"><span class="dot ok pulse"></span><span>正在思考与执行中…</span></div>`);
  }

  const switchedSession = lastRenderedSid !== sid;
  lastRenderedSid = sid;
  const atBottom = switchedSession || (feedEl.scrollHeight - feedEl.scrollTop - feedEl.clientHeight < 80);
  feedEl.innerHTML = `<div class="feed-col">${parts.join('')}</div>`;
  if (atBottom) feedEl.scrollTop = feedEl.scrollHeight;
}

function renderNewModal() {
  const modal = document.getElementById('new-modal');
  if (!state.showNewModal) { modal.className = 'modal-backdrop hidden'; return; }
  modal.className = 'modal-backdrop';

  const wsSel = document.getElementById('new-ws');
  const workspaces = state.snapshot?.workspaces || [];
  const chosen = state.newModalWsId || wsSel.value;
  wsSel.innerHTML = `<option value="">（手动填写目录路径）</option>` + workspaces.map((w) =>
    `<option value="${esc(w.workspaceId)}">${esc(w.title)} — ${esc(w.path)}</option>`
  ).join('');
  if (chosen) wsSel.value = chosen;

  document.querySelectorAll('.preset-card').forEach((c) => {
    c.classList.toggle('selected', c.dataset.preset === state.selectedPreset);
  });

  const mSel = document.getElementById('new-model');
  const effEl = document.getElementById('new-efforts');
  if (!state.newModalModelKey && state.modelCatalog?.default?.provider && state.modelCatalog?.default?.model) {
    state.newModalModelKey = `${state.modelCatalog.default.provider}::${state.modelCatalog.default.model}`;
    state.newModalEffort = state.modelCatalog.default.reasoningEffort || '';
  }
  populateModelSelect(mSel, state.newModalModelKey);
  const [prov, mod] = (state.newModalModelKey || mSel.value || '').split('::');
  if (prov && mod) renderEffortButtons(effEl, prov, mod, state.newModalEffort, 'data-new-effort');
  else { effEl.className = 'seg-inline hidden'; effEl.innerHTML = ''; }
}

function renderWsModal() {
  document.getElementById('ws-modal').className = state.showWsModal ? 'modal-backdrop' : 'modal-backdrop hidden';
}

function renderStateAttrs() {
  document.body.dataset.pane = state.pane;
  document.querySelectorAll('.sf-btn').forEach((b) => b.classList.toggle('active', b.dataset.filter === state.filter));
  document.querySelectorAll('[data-send-mode]').forEach((b) => b.classList.toggle('active', b.dataset.sendMode === state.sendMode));
}

function renderAll() {
  renderStateAttrs();
  renderFooterStatus();
  renderWorkspaceTree();
  renderPendingStrip();
  renderDetailPane();
  renderNewModal();
  renderWsModal();
}

// ── Event Wiring ─────────────────────────────────────────────────────────

function buildContextSummary() {
  const sid = state.selectedSessionId;
  const sess = (state.snapshot?.sessions || []).find((s) => s.sessionId === sid);
  const ws = resolveWorkspaceForSession(sess);
  const entries = state.sessionDetail?.history?.entries || [];
  const recent = entries
    .filter((e) => e.role === 'user' || e.role === 'assistant' || (e.role === 'tool_result' && e.isError))
    .slice(-10)
    .map((e) => `[${e.role} #${e.seq}]\n${e.text || e.detail || ''}`)
    .join('\n\n');
  return {
    label: `DSH: ${ws ? `${ws.title} / ` : ''}${sess?.title || shortSid(sid)}`,
    description: `DSH 会话 ${sid} (${ws?.title || '未分组'}, ${sess?.cwd || '-'})`,
    text: `DeepSeek Harness 会话摘要\n- 工作区: ${ws?.title || '未分组'} (${ws?.path || sess?.cwd || '-'})\n- sessionId: ${sid}\n- 标题: ${sess?.title || '-'}\n- 模式: ${sess?.mode || '-'}\n\n最近对话:\n${recent || '（无消息）'}`,
  };
}

document.addEventListener('click', async (ev) => {
  const target = ev.target.closest(
    '[data-new-in-ws], [data-toggle-ws], [data-select-session], [data-approve], [data-reject], [data-q-toggle], [data-submit-question], [data-ctl], [data-filter], [data-send-mode], [data-preset], [data-set-effort], [data-new-effort], [data-copy-sid], [data-copy-code], button',
  );
  if (!target) return;

  if (target.dataset.newInWs) {
    ev.stopPropagation();
    state.newModalWsId = target.dataset.newInWs;
    state.showNewModal = true;
    renderNewModal();
    return;
  }

  if (target.dataset.toggleWs) {
    const id = target.dataset.toggleWs;
    if (state.collapsedWorkspaces.has(id)) state.collapsedWorkspaces.delete(id);
    else state.collapsedWorkspaces.add(id);
    renderWorkspaceTree();
    return;
  }

  if (target.id === 'btn-back-list') {
    state.pane = 'list';
    renderStateAttrs();
    return;
  }

  if (target.id === 'btn-refresh' || target.id === 'btn-retry-conn') {
    await Promise.all([refreshSnapshot({ forceRefresh: true }), fetchModelCatalog()]);
    showToast('已同步最新状态');
    return;
  }

  if (target.id === 'btn-new-session') {
    const curSess = (state.snapshot?.sessions || []).find((s) => s.sessionId === state.selectedSessionId);
    const curWs = resolveWorkspaceForSession(curSess);
    state.newModalWsId = curWs?.workspaceId || '';
    state.showNewModal = true;
    renderNewModal();
    return;
  }

  if (target.id === 'btn-close-modal' || target.id === 'btn-cancel-modal') {
    state.showNewModal = false;
    renderNewModal();
    return;
  }

  if (target.id === 'btn-add-ws') {
    state.showWsModal = true;
    renderWsModal();
    return;
  }

  if (target.id === 'btn-close-ws-modal' || target.id === 'btn-cancel-ws-modal') {
    state.showWsModal = false;
    renderWsModal();
    return;
  }

  if (target.id === 'btn-ws-add-submit') {
    const p = document.getElementById('ws-add-path').value.trim();
    if (!p) return;
    target.disabled = true;
    try {
      await callTool('dsh_workspace_manage', { action: 'add', path: p });
      document.getElementById('ws-add-path').value = '';
      state.showWsModal = false;
      renderWsModal();
      showToast('已添加工作区');
      await refreshSnapshot({ quiet: true });
    } catch (err) {
      showToast(err.message, 'danger');
    } finally {
      target.disabled = false;
    }
    return;
  }

  if (target.id === 'btn-toggle-thinking') {
    state.includeThinking = !state.includeThinking;
    state.includeToolResults = state.includeThinking;
    await refreshSelectedDetail();
    return;
  }

  if (target.dataset.preset) {
    state.selectedPreset = target.dataset.preset;
    renderNewModal();
    return;
  }

  if (target.dataset.setEffort && state.selectedSessionId) {
    const selVal = document.getElementById('composer-model')?.value || '';
    const [prov, mod] = selVal.split('::');
    const sess = (state.snapshot?.sessions || []).find((s) => s.sessionId === state.selectedSessionId);
    const cur = parseModelSelection(sess);
    await switchSessionModel(state.selectedSessionId, prov || cur?.provider, mod || cur?.model, target.dataset.setEffort);
    return;
  }

  if (target.dataset.newEffort) {
    state.newModalEffort = target.dataset.newEffort;
    renderNewModal();
    return;
  }

  if (target.id === 'btn-create-submit') {
    const wsId = document.getElementById('new-ws').value || undefined;
    const cwd = document.getElementById('new-cwd').value.trim() || undefined;
    const initialPrompt = document.getElementById('new-prompt').value.trim() || undefined;
    const modelVal = document.getElementById('new-model')?.value || state.newModalModelKey || '';
    const [prov, mod] = modelVal.split('::');
    target.disabled = true;
    try {
      const created = await callTool('app_quick_create', { workspaceId: wsId, cwd, preset: state.selectedPreset });
      if (prov && mod) {
        const args = { sessionId: created.sessionId, action: 'use_model', provider: prov, model: mod };
        if (state.newModalEffort) args.reasoningEffort = state.newModalEffort;
        await callTool('dsh_session_action', args);
        state.modelOverrides[created.sessionId] = { provider: prov, model: mod, reasoningEffort: state.newModalEffort || null };
      }
      if (initialPrompt) {
        await callTool('app_quick_send', { sessionId: created.sessionId, text: initialPrompt, mode: 'queue' });
      }
      state.showNewModal = false;
      state.selectedSessionId = created.sessionId;
      state.pane = 'chat';
      document.getElementById('new-prompt').value = '';
      showToast('已创建会话');
      await refreshSnapshot({ quiet: true });
    } catch (err) {
      showToast(err.message, 'danger');
    } finally {
      target.disabled = false;
    }
    return;
  }

  if (target.dataset.filter) {
    state.filter = target.dataset.filter;
    renderStateAttrs();
    renderWorkspaceTree();
    return;
  }

  if (target.dataset.sendMode) {
    state.sendMode = target.dataset.sendMode;
    renderStateAttrs();
    return;
  }

  if (target.dataset.copySid) {
    const ok = await copyText(target.dataset.copySid);
    showToast(ok ? '已复制 sessionId' : '复制失败', ok ? 'info' : 'danger');
    return;
  }

  if (target.dataset.copyCode !== undefined) {
    const ok = await copyText(codeStore[Number(target.dataset.copyCode)] || '');
    if (ok) {
      target.innerHTML = `${ICONS.check}<span>已复制</span>`;
      setTimeout(() => { target.innerHTML = `${ICONS.copy}<span>复制</span>`; }, 1400);
    }
    return;
  }

  if (target.dataset.approve || target.dataset.reject) {
    const eventId = target.dataset.approve || target.dataset.reject;
    const decision = target.dataset.approve ? 'allowed-once' : 'rejected';
    target.disabled = true;
    try {
      await callTool('app_decide_approval', { sessionId: target.dataset.sid, eventId, decision });
      showToast(decision === 'allowed-once' ? '已批准' : '已拒绝');
      await refreshSnapshot({ quiet: true });
    } catch (err) {
      showToast(err.message, 'danger');
      target.disabled = false;
    }
    return;
  }

  if (target.dataset.qToggle) {
    const dKey = target.dataset.qToggle;
    const multi = target.dataset.qMulti === '1';
    const label = target.dataset.qLabel;
    if (!state.questionDrafts[dKey]) state.questionDrafts[dKey] = { selected: new Set(), custom: '' };
    const set = state.questionDrafts[dKey].selected;
    if (set.has(label)) set.delete(label);
    else { if (!multi) set.clear(); set.add(label); }
    renderPendingStrip();
    return;
  }

  if (target.dataset.submitQuestion) {
    const keyPrefix = target.dataset.submitQuestion;
    const sessionId = target.dataset.sid;
    const qGroup = (state.snapshot?.pending?.questions || []).find(
      (g) => (g.eventId || g.callId || 'q') === keyPrefix && g.sessionId === sessionId,
    );
    if (!qGroup) return;
    const answers = (qGroup.questions || []).map((q) => {
      const d = state.questionDrafts[`${keyPrefix}:${q.id}`] || { selected: new Set(), custom: '' };
      return { id: q.id, selected: [...d.selected], ...(d.custom.trim() ? { custom: d.custom.trim() } : {}) };
    });
    target.disabled = true;
    try {
      await callTool('app_answer_question', {
        sessionId,
        eventId: target.dataset.eid || undefined,
        callId: target.dataset.cid || undefined,
        answers,
      });
      showToast('已提交回答');
      await refreshSnapshot({ quiet: true });
    } catch (err) {
      showToast(err.message, 'danger');
      target.disabled = false;
    }
    return;
  }

  if (target.dataset.ctl && state.selectedSessionId) {
    try {
      await callTool('app_quick_control', { sessionId: state.selectedSessionId, action: target.dataset.ctl });
      showToast('已执行');
      await refreshSnapshot({ quiet: true });
    } catch (err) {
      showToast(err.message, 'danger');
    }
    return;
  }

  if (target.id === 'btn-attach-ctx') {
    const ctx = buildContextSummary();
    try {
      await app.updateModelContext({
        content: [{ type: 'text', text: ctx.text, _meta: { 'com.google.antigravity/ui': { label: ctx.label, description: ctx.description } } }],
      });
      showToast('已带入 AGY 下一条消息上下文');
    } catch (err) { showToast(err.message, 'danger'); }
    return;
  }

  if (target.id === 'btn-ask-agy') {
    const ctx = buildContextSummary();
    try {
      await app.sendMessage({
        role: 'user',
        content: { type: 'text', text: `请结合下面这个 DSH 会话的最新进展帮我检查结果并给出建议：\n\n${ctx.text}` },
      });
      showToast('已发给当前 AGY 对话');
    } catch (err) { showToast(err.message, 'danger'); }
    return;
  }

  if (target.id === 'btn-send-prompt') {
    await handleSendPrompt();
    return;
  }

  if (target.dataset.selectSession) {
    state.selectedSessionId = target.dataset.selectSession;
    state.pane = 'chat';
    renderAll();
    await refreshSelectedDetail();
    if (supportsLongPoll) {
      longPollRunning = false;
      ensureEventLoop();
    }
  }
});

document.addEventListener('input', (ev) => {
  if (ev.target.id === 'search-input') {
    state.search = ev.target.value;
    renderWorkspaceTree();
  } else if (ev.target.dataset.qCustom) {
    const k = ev.target.dataset.qCustom;
    if (!state.questionDrafts[k]) state.questionDrafts[k] = { selected: new Set(), custom: '' };
    state.questionDrafts[k].custom = ev.target.value;
  } else if (ev.target.id === 'composer-input') {
    ev.target.style.height = 'auto';
    ev.target.style.height = Math.min(160, Math.max(36, ev.target.scrollHeight)) + 'px';
  }
});

document.addEventListener('change', async (ev) => {
  if (ev.target.id === 'composer-model' && state.selectedSessionId) {
    const [prov, mod] = (ev.target.value || '').split('::');
    const sess = (state.snapshot?.sessions || []).find((s) => s.sessionId === state.selectedSessionId);
    const cur = parseModelSelection(sess);
    if (prov && mod) await switchSessionModel(state.selectedSessionId, prov, mod, cur?.reasoningEffort || null);
  } else if (ev.target.id === 'new-model') {
    state.newModalModelKey = ev.target.value || '';
    const [prov, mod] = state.newModalModelKey.split('::');
    const info = findModelInfo(prov, mod);
    const efforts = info?.model?.reasoning?.efforts || [];
    if (efforts.length && !efforts.some((e) => e.id === state.newModalEffort)) {
      state.newModalEffort = info?.model?.reasoning?.defaultEffort || efforts[0].id;
    }
    renderNewModal();
  }
});

document.addEventListener('keydown', async (ev) => {
  if (ev.key === 'Escape') {
    if (state.showNewModal) { state.showNewModal = false; renderNewModal(); }
    if (state.showWsModal) { state.showWsModal = false; renderWsModal(); }
  } else if (ev.target.id === 'composer-input' && ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey)) {
    ev.preventDefault();
    await handleSendPrompt();
  }
});

document.addEventListener('visibilitychange', () => {
  if (!document.hidden && state.connected) {
    refreshSnapshot({ quiet: true });
    if (supportsLongPoll) ensureEventLoop();
  }
});

async function handleSendPrompt() {
  const input = document.getElementById('composer-input');
  const text = input.value.trim();
  if (!text || !state.selectedSessionId) return;
  input.disabled = true;
  try {
    await callTool('app_quick_send', { sessionId: state.selectedSessionId, text, mode: state.sendMode });
    input.value = '';
    input.style.height = '36px';
    showToast('已发送');
    await refreshSnapshot({ quiet: true });
  } catch (err) {
    showToast(err.message, 'danger');
  } finally {
    input.disabled = false;
    input.focus();
  }
}

// ── Lifecycle ────────────────────────────────────────────────────────────

app.ontoolinput = () => {};
app.ontoolresult = (result) => {
  if (result?.structuredContent) {
    applySnapshot(result.structuredContent);
    if (state.selectedSessionId && state.snapshot?.status?.online) {
      refreshSelectedDetail({ quiet: true });
    }
  }
};
app.onhostcontextchanged = (ctx) => applyHostTheme(ctx);

async function init() {
  await app.connect();
  state.connected = true;
  state.hostCapabilities = app.getHostCapabilities() || {};
  applyHostTheme(app.getHostContext());
  renderAll();
  await Promise.all([refreshSnapshot({ quiet: true }), fetchModelCatalog()]);
}

init().catch((err) => showToast(`初始化失败: ${err.message}`, 'danger'));
