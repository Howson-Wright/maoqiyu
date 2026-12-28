/**
 * DshHostClient — Adaptive HTTP + Persistent Multiplexed WebSocket client
 * for DeepSeek Harness (DSH) 0.3.x & 0.4.x Typert Remote API.
 *
 * Security:
 * - Reads login token strictly from env (DSH_URL / DSH_TOKEN) or local bridge files
 *   (~/.maoqiyu/host.json from bundled maoqiyu-bridge, or compatible ~/.dshctl/host.json).
 * - Never exposes raw tokens or API cookies in returned payloads or error messages.
 * - Uses two distinct Peers:
 *     1. HTTP RPC Peer (interactions=none) for resilient unary calls
 *     2. WS Mux Peer (interactions=answer) for persistent $events, workspace/follow,
 *        and on-demand streams (session/searchStream, job/list, job/follow).
 *   Because DSH revokes an API Peer cookie when its /api/remote.mux socket closes,
 *   the WS Peer always exchanges a fresh cookie before opening each socket.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';

const DEFAULT_BASE = 'http://127.0.0.1:3080';

// Persistent loopback Keep-Alive connection pools (eliminates per-RPC TCP handshake overhead)
const HTTP_AGENT = new http.Agent({
  keepAlive: true,
  keepAliveMsecs: 30000,
  maxSockets: 10,
  maxFreeSockets: 4,
});
const HTTPS_AGENT = new https.Agent({
  keepAlive: true,
  keepAliveMsecs: 30000,
  maxSockets: 10,
  maxFreeSockets: 4,
});

const STATIC_CATALOG_TTL_MS = 60_000;
const SESSION_LIST_CACHE_TTL_MS = 4_000;
const JOBS_CACHE_TTL_MS = 8_000;

export class DshError extends Error {
  constructor(message, code = 'dsh/error', details = undefined) {
    super(message);
    this.name = 'DshError';
    this.code = code;
    this.details = details;
  }
}

function candidateHostFiles() {
  if (process.env.MAOQIYU_HOST_FILE) return [process.env.MAOQIYU_HOST_FILE];
  if (process.env.DSHCTL_HOST_FILE) return [process.env.DSHCTL_HOST_FILE];

  const files = [];
  if (process.env.MAOQIYU_HOME) {
    files.push(path.join(process.env.MAOQIYU_HOME, 'host.json'));
  }
  if (process.env.DSHCTL_HOME) {
    files.push(path.join(process.env.DSHCTL_HOME, 'host.json'));
  }
  if (files.length > 0) return [...new Set(files)];

  return [
    path.join(os.homedir(), '.maoqiyu', 'host.json'),
    path.join(os.homedir(), '.dshctl', 'host.json'),
  ];
}

function computeBridgeSignature() {
  const parts = [];
  for (const file of candidateHostFiles()) {
    try {
      const stat = fs.statSync(file);
      parts.push(`${file}:${stat.mtimeMs}:${stat.size}`);
    } catch {
      parts.push(`${file}:missing`);
    }
  }
  return parts.join('|');
}

function splitUrlToken(raw, source) {
  let text = (raw || '').trim();
  if (!text) throw new DshError(`DSH 地址为空（${source}）`, 'dsh/invalid-url');
  if (!text.includes('://')) text = 'http://' + text;
  let u;
  try {
    u = new URL(text);
  } catch {
    throw new DshError(`无效的 DSH 地址（${source}）：需要 http(s)://host:port`, 'dsh/invalid-url');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new DshError(`无效的 DSH 协议（${source}）：仅支持 http/https`, 'dsh/invalid-url');
  }
  const tokens = u.searchParams.getAll('token').filter(Boolean);
  if (tokens.length > 1) {
    throw new DshError(`DSH 地址包含多个 token 参数（${source}）`, 'dsh/invalid-url');
  }
  const token = tokens[0] || null;
  const pathname = u.pathname.replace(/\/+$/, '');
  const base = `${u.protocol}//${u.host}${pathname}`;
  return { base, token };
}

function readSingleBridgeFile(file) {
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    return null;
  }
  let text;
  try {
    text = fs.readFileSync(file, 'utf-8').trim();
  } catch {
    return null;
  }
  if (!text) return null;
  let url = null;
  let pid = null;
  let profile = null;
  let bridge = null;
  let updatedAt = null;
  if (text.startsWith('{')) {
    try {
      const data = JSON.parse(text);
      if (data && typeof data === 'object') {
        url = typeof data.url === 'string' ? data.url.trim()
          : (typeof data.loginUrl === 'string' ? data.loginUrl.trim() : null);
        pid = data.pid ?? null;
        profile = data.profile ?? null;
        bridge = typeof data.bridge === 'string' ? data.bridge : null;
        updatedAt = data.updatedAt ?? null;
      }
    } catch {
      return null;
    }
  } else if (text.startsWith('http://') || text.startsWith('https://')) {
    url = text;
  }
  if (!url) return null;
  return { url, pid, profile, bridge, updatedAt, mtimeMs: stat.mtimeMs, file };
}

function readBridgeFile() {
  let best = null;
  for (const file of candidateHostFiles()) {
    const parsed = readSingleBridgeFile(file);
    if (!parsed) continue;
    if (!best || parsed.mtimeMs > best.mtimeMs) {
      best = parsed;
    }
  }
  return best;
}

function canonicalLocalPath(p) {
  let resolved;
  try {
    resolved = fs.realpathSync(p);
  } catch {
    resolved = path.resolve(p);
  }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function extractSetCookies(headers) {
  const raw = headers['set-cookie'];
  if (!raw) return null;
  const list = Array.isArray(raw) ? raw : [raw];
  const pairs = list
    .map((v) => String(v).split(';', 1)[0].trim())
    .filter(Boolean);
  return pairs.length ? pairs.join('; ') : null;
}

function httpRequest(urlStr, { method = 'GET', headers = {}, body = null, timeoutMs = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const isHttps = u.protocol === 'https:';
    const mod = isHttps ? https : http;
    const req = mod.request(
      {
        protocol: u.protocol,
        hostname: u.hostname,
        port: u.port || (isHttps ? 443 : 80),
        path: u.pathname + u.search,
        method,
        agent: isHttps ? HTTPS_AGENT : HTTP_AGENT,
        headers: { ...headers },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode || 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
      },
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy(new DshError(`请求超时（${timeoutMs}ms）`, 'dsh/timeout'));
    });
    req.on('error', (err) => reject(err));
    if (body) req.write(body);
    req.end();
  });
}

function extractCompactStreamText(records) {
  let text = '';
  let thinking = '';
  const tools = [];
  if (!Array.isArray(records)) return { text, thinking, tools };
  for (const rec of records) {
    if (!rec || typeof rec !== 'object') continue;
    if (rec.type === 'text-chunks' && Array.isArray(rec.texts)) {
      text += rec.texts.join('');
    } else if (rec.type === 'reasoning-chunks' && Array.isArray(rec.texts)) {
      thinking += rec.texts.join('');
    } else if (rec.type === 'tool-call-chunks' && rec.name) {
      tools.push({ id: rec.id || null, name: rec.name });
    }
  }
  return { text, thinking, tools };
}

export function extractText(content) {
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => b && typeof b === 'object' && b.type === 'text')
    .map((b) => String(b.text ?? ''))
    .join('');
}

export function extractReasoning(content) {
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => b && typeof b === 'object' && b.type === 'reasoning')
    .map((b) => String(b.text ?? b.summary ?? ''))
    .join('');
}

export function projValue(summary, key) {
  return summary?.projections?.values?.[key];
}

export function formatHistoryEntry(entry, { includeThinking = false, includeToolResults = false } = {}) {
  const ev = entry?.event;
  if (!ev || typeof ev !== 'object') return null;
  const seq = ev.seq;
  const kind = ev.type;
  const data = ev.data || {};
  const ts = ev.timestamp ?? ev.ts ?? null;

  if (kind === 'user/message') {
    const sourceKind = data?.source?.kind || 'unknown';
    const text = extractText(data.content);
    if (sourceKind !== 'user' && !includeToolResults) return null;
    return { seq, ts, role: sourceKind === 'user' ? 'user' : 'injected', sourceKind, text };
  }
  if (kind === 'assistant/message') {
    const msg = data.message || {};
    const text = extractText(msg.content);
    const thinking = includeThinking ? extractReasoning(msg.content) : '';
    if (!text && !thinking) return null;
    const item = { seq, ts, role: 'assistant', text };
    if (thinking) item.thinking = thinking;
    return item;
  }
  if (kind === 'tool/call') {
    const name = data.name || data.toolName || '?';
    let args = data.arguments ?? data.input ?? '';
    if (typeof args !== 'string') {
      try { args = JSON.stringify(args); } catch { args = String(args); }
    }
    return {
      seq,
      ts,
      role: 'tool_call',
      toolName: name,
      callId: data.callId || data.id || null,
      argumentsPreview: args.length > 400 ? args.slice(0, 400) + '…' : args,
    };
  }
  if (kind === 'tool/result') {
    const err = data.error || data.failure;
    if (!err && !includeToolResults) return null;
    const msg = data.message || {};
    const text = extractText(msg.content) || extractText(data.content);
    let errorText = '';
    if (err) {
      errorText = typeof err === 'object'
        ? (err.message || err.code || err.name || JSON.stringify(err))
        : String(err);
    }
    return {
      seq,
      ts,
      role: 'tool_result',
      isError: Boolean(err),
      detail: (errorText || text).slice(0, 500),
    };
  }
  if (kind === 'turn/end') {
    const reason = data.reason;
    const reasonKind = typeof reason === 'object' && reason ? (reason.kind || '?') : String(reason ?? '?');
    const errorMsg = typeof reason === 'object' && reason?.error
      ? (reason.error.message || reason.error.code || '')
      : '';
    return {
      seq,
      ts,
      role: 'turn_end',
      turn: data.turn ?? null,
      reason: reasonKind,
      error: errorMsg || null,
    };
  }
  if (kind === 'approval/asked') {
    return {
      seq,
      ts,
      role: 'approval_asked',
      id: data.id ?? null,
      toolName: data.toolName ?? null,
      reason: data.reason ?? null,
    };
  }
  if (kind === 'approval/decided') {
    return {
      seq,
      ts,
      role: 'approval_decided',
      id: data.id ?? null,
      outcome: data.outcome ?? null,
    };
  }
  return null;
}

export class DshHostClient {
  constructor() {
    this.base = DEFAULT_BASE;
    this._token = null;
    this._bridgeSig = '';
    this._bridgeMeta = null;

    // HTTP RPC peer cookie (interactions=none)
    this._httpCookie = null;

    // Persistent WS mux peer (interactions=answer)
    this._ws = null;
    this._wsCookie = null;
    this._wsState = 'disconnected'; // disconnected | connecting | connected | offline
    this._wsLastError = null;
    this._wsConnectPromise = null;
    this._reconnectTimer = null;
    this._reconnectDelayMs = 1500;
    this._closed = false;

    // Multiplexed streams map: streamId -> handler({ type, value, error })
    this._streams = new Map();

    // $events state
    this._eventsStreamId = null;
    this._eventsClientId = null;
    this._wsReadyAt = 0;
    this._hostInfo = null;
    this._pendingApprovals = new Map();   // eventId -> { eventId, sessionId, toolName, callId, reason, receivedAt }
    this._pendingQuestions = new Map();   // eventId -> { eventId, sessionId, callId, questions, timeoutId, receivedAt }
    this._recentEvents = [];              // ring buffer of recent emit events (max 50)

    // workspace/follow state
    this._wsFollowStreamId = null;
    this._workspacesReady = false;
    this._workspaces = new Map();         // workspaceId -> WorkspaceView
    this._workspaceOrder = [];            // workspaceId[]
    this._environments = new Map();       // environmentId -> EnvironmentView (DSH 0.4+)
    this._archivedSessions = new Set();
    this._pinnedSessions = [];

    // session/control live projection state (DSH 0.4+)
    this._sessionControlStreamId = null;
    this._liveProjections = new Map();    // sessionId -> { asOfSeq, values }

    // Active session/follow live stream cache (DSH 0.4+ / graceful fallback)
    this._follow = null;                  // { sessionId, streamId, ready, readyPromise, recordsBySeq, cursor, projections, liveAssistant, lastAccessAt }
    this._followIdleTimer = null;

    // Event bus & monotonic state versioning for zero-polling UI long-poll
    this._version = 1;
    this._scopeVersions = new Map();      // scope -> version
    this._changeWaiters = new Set();      // { sinceVersion, sessionId, resolve, timer }

    // Hot memory caches (eliminate redundant per-refresh HTTP RPCs)
    this._staticCache = {
      catalog: null,
      presets: null,
      perms: null,
      fetchedAt: 0,
    };
    this._sessionListCache = {
      items: null,
      fetchedAt: 0,
      dirty: true,
    };
    this._jobsCache = new Map();          // sessionId -> { jobs, fetchedAt }

    // Lightweight transport telemetry
    this._stats = {
      httpCalls: 0,
      wsFrames: 0,
      cacheHits: 0,
      followSnapshots: 0,
      followLiveChunks: 0,
      startedAt: Date.now(),
    };

    // Protocol feature flags (auto-detected)
    this.capabilities = {
      searchStream: null,       // true on DSH 0.4.0-alpha.2+, false on 0.3.x
      multiRootWorkspace: false, // true once workspace/follow delivers environments
      sessionWait: null,        // true on 0.3+ & 0.4+
      sessionControl: null,     // true once session/control delivers baseline
      sessionFollow: null,      // true once session/follow delivers snapshot
    };

    this._tz = null;
    try {
      this._tz = process.env.DSHCTL_TIME_ZONE || process.env.TZ
        || Intl.DateTimeFormat().resolvedOptions().timeZone || null;
    } catch {
      this._tz = null;
    }
  }

  /** Reload base URL & token from env or local bridge host.json. Returns true if target changed. */
  reloadConfig() {
    const prevBase = this.base;
    const prevToken = this._token;

    const envUrl = process.env.DSH_URL || null;
    const envToken = process.env.DSH_TOKEN || null;
    this._bridgeSig = computeBridgeSignature();
    const bridge = readBridgeFile();
    this._bridgeMeta = bridge
      ? { pid: bridge.pid, profile: bridge.profile, bridge: bridge.bridge, updatedAt: bridge.updatedAt }
      : null;

    const rawUrl = envUrl || bridge?.url || DEFAULT_BASE;
    const { base, token: urlToken } = splitUrlToken(rawUrl, envUrl ? 'DSH_URL' : (bridge ? 'host.json' : 'default'));

    let token = urlToken || envToken || null;
    if (!token && bridge?.url) {
      try {
        const parsed = splitUrlToken(bridge.url, 'host.json');
        if (parsed.token && parsed.base === base) token = parsed.token;
      } catch {
        // ignore
      }
    }

    this.base = base;
    this._token = token ? token.trim() : null;

    const changed = this.base !== prevBase || this._token !== prevToken;
    if (changed) {
      this._httpCookie = null;
      this._workspacesReady = false;
      this._wsReadyAt = 0;
      this._liveProjections.clear();
      this._invalidateAllCaches();
      this._stopSessionFollow();
      this.capabilities = {
        searchStream: null,
        multiRootWorkspace: false,
        sessionWait: null,
        sessionControl: null,
        sessionFollow: null,
      };
      if (this._ws) {
        try { this._ws.close(1000); } catch {}
      }
      this._bumpVersion('global');
    }
    return changed;
  }

  get version() {
    return this._version;
  }

  getStats() {
    return {
      ...this._stats,
      version: this._version,
      wsState: this._wsState,
      followedSessionId: this._follow?.sessionId || null,
      followReady: Boolean(this._follow?.ready),
      liveProjectionCount: this._liveProjections.size,
    };
  }

  _invalidateAllCaches() {
    this._staticCache = { catalog: null, presets: null, perms: null, fetchedAt: 0 };
    this._sessionListCache = { items: null, fetchedAt: 0, dirty: true };
    this._jobsCache.clear();
  }

  _invalidateSessionList() {
    this._sessionListCache.dirty = true;
  }

  /** Increment monotonic state version and immediately wake matching long-poll waiters. */
  _bumpVersion(...scopes) {
    this._version += 1;
    const v = this._version;
    const list = scopes.length ? scopes : ['global'];
    for (const s of list) {
      this._scopeVersions.set(s, v);
    }
    if (this._changeWaiters.size === 0) return;

    const isGlobal = list.includes('global') || list.includes('sessions') || list.includes('workspaces') || list.includes('interactions') || list.includes('connection');
    for (const waiter of [...this._changeWaiters]) {
      if (v <= waiter.sinceVersion) continue;
      const matchesSession = waiter.sessionId && list.includes(`session:${waiter.sessionId}`);
      if (isGlobal || matchesSession || !waiter.sessionId) {
        this._changeWaiters.delete(waiter);
        clearTimeout(waiter.timer);
        waiter.resolve({
          changed: true,
          version: v,
          scopes: list,
        });
      }
    }
  }

  /** Wait until state version advances past sinceVersion (or timeout expires). Zero polling. */
  waitForChange(sinceVersion, { sessionId = null, timeoutMs = 15000 } = {}) {
    const target = Number(sinceVersion) || 0;
    if (this._version > target) {
      return Promise.resolve({
        changed: true,
        version: this._version,
        scopes: ['immediate'],
      });
    }
    const clampedTimeout = Math.max(250, Math.min(25000, Number(timeoutMs) || 15000));
    return new Promise((resolve) => {
      const waiter = {
        sinceVersion: target,
        sessionId: sessionId || null,
        resolve,
        timer: null,
      };
      waiter.timer = setTimeout(() => {
        this._changeWaiters.delete(waiter);
        resolve({
          changed: this._version > target,
          version: this._version,
          scopes: [],
        });
      }, clampedTimeout);
      if (waiter.timer.unref) waiter.timer.unref();
      this._changeWaiters.add(waiter);
    });
  }

  /** Check if any candidate host.json changed on disk (e.g., DSH restarted). */
  _checkBridgeChanged() {
    const sig = computeBridgeSignature();
    if (sig !== this._bridgeSig) {
      return this.reloadConfig();
    }
    return false;
  }

  _authError() {
    return new DshError(
      '未认证（HTTP 401）：缺少可用登录令牌。桌面版请启动 DeepSeek Harness 并确认已启用内置的 maoqiyu-bridge（写入 ~/.maoqiyu/host.json，亦兼容 ~/.dshctl/host.json）；Web 版请设置 DSH_URL（含 ?token=）或 DSH_TOKEN。',
      'dsh/unauthenticated',
    );
  }

  _cannotConnectError(reason) {
    return new DshError(
      `无法连接 DSH Host (${this.base})：${reason}。请确认 DeepSeek Harness Desktop 正在运行且已启用 maoqiyu-bridge 桥接插件，或通过 dsh --profile web 启动服务。`,
      'dsh/offline',
    );
  }

  async _exchangeToken(interactions = 'none') {
    this._checkBridgeChanged();
    if (!this._token) {
      this.reloadConfig();
    }
    if (!this._token) throw this._authError();

    const qs = new URLSearchParams({ token: this._token, interactions }).toString();
    let res;
    try {
      res = await httpRequest(`${this.base}/connect?${qs}`, { method: 'GET', timeoutMs: 15000 });
    } catch (err) {
      throw this._cannotConnectError(err.code || err.message);
    }
    const cookie = extractSetCookies(res.headers);
    if (cookie && [200, 301, 302, 303, 307, 308].includes(res.status)) {
      return cookie;
    }
    if ([400, 401, 403].includes(res.status)) {
      throw new DshError(
        `登录令牌无效或已过期（HTTP ${res.status}）。若 DSH 刚重启，请稍候桥接插件刷新 ~/.maoqiyu/host.json（或 ~/.dshctl/host.json），或重新复制登录链接。`,
        'dsh/token-expired',
      );
    }
    throw new DshError(`令牌交换失败（HTTP ${res.status}）`, 'dsh/auth-failed');
  }

  async _rpcWithCookie(method, args, cookie, timeoutMs = 60000) {
    const body = Buffer.from(
      JSON.stringify({
        type: 'client-request',
        rpcId: crypto.randomUUID(),
        method,
        payload: { args: args ?? {} },
      }),
      'utf-8',
    );
    let res;
    for (let netAttempt = 0; netAttempt < 2; netAttempt++) {
      try {
        this._stats.httpCalls += 1;
        res = await httpRequest(`${this.base}/api/${method}`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'content-length': String(body.length),
            ...(cookie ? { cookie } : {}),
          },
          body,
          timeoutMs,
        });
        break;
      } catch (err) {
        if (err instanceof DshError) throw err;
        // Transparently retry once if a pooled Keep-Alive socket was closed by idle peer
        if (netAttempt === 0 && (err.code === 'ECONNRESET' || err.code === 'EPIPE' || err.code === 'ERR_SOCKET_CLOSED')) {
          continue;
        }
        throw this._cannotConnectError(err.code || err.message);
      }
    }

    if (res.status === 401) {
      throw new DshError('HTTP 401', 'dsh/http-401');
    }
    if (res.status === 403) {
      const detail = res.body.toString('utf-8').slice(0, 240);
      throw new DshError(`请求被拒绝（HTTP 403）${method}${detail ? `: ${detail}` : ''}`, 'dsh/forbidden');
    }
    if (res.status === 404) {
      throw new DshError(`端点 ${method} 不存在（HTTP 404）`, 'dsh/not-found');
    }
    if (res.status < 200 || res.status >= 300) {
      const detail = res.body.toString('utf-8').slice(0, 300);
      throw new DshError(`HTTP ${res.status} ${method}: ${detail}`, 'dsh/http-error');
    }

    let env;
    try {
      env = JSON.parse(res.body.toString('utf-8'));
    } catch {
      throw new DshError(`${method} 返回了无法解析的 JSON`, 'dsh/bad-json');
    }
    const result = env?.result;
    if (!result || typeof result !== 'object' || !('ok' in result)) {
      throw new DshError(`${method} 返回了意外响应格式`, 'dsh/bad-envelope');
    }
    if (!result.ok) {
      const err = result.error || {};
      throw new DshError(
        `${err.code || 'internal'}: ${err.message || ''}`,
        err.code || 'dsh/rpc-error',
        err.details,
      );
    }
    return result.value;
  }

  /** Execute a unary Typert Remote RPC over HTTP with automatic token refresh & hot host.json reload. */
  async rpc(method, args = {}, { timeoutMs = 120000 } = {}) {
    if (this._checkBridgeChanged()) {
      this._scheduleWsReconnect(50);
    }
    if (!this._httpCookie && this._token) {
      this._httpCookie = await this._exchangeToken('none');
    }

    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const val = await this._rpcWithCookie(method, args, this._httpCookie, timeoutMs);
        // Ensure background WS mux is alive whenever Host is reachable
        if (this._wsState === 'disconnected' || this._wsState === 'offline') {
          this.ensureWsConnected().catch(() => {});
        }
        this._onAfterRpcMutation(method, args);
        return val;
      } catch (err) {
        if (attempt === 0 && (err.code === 'dsh/http-401' || err.code === 'dsh/offline')) {
          this.reloadConfig();
          if (this._token) {
            try {
              this._httpCookie = await this._exchangeToken('none');
              continue;
            } catch (exErr) {
              throw exErr;
            }
          }
          if (err.code === 'dsh/http-401') throw this._authError();
        }
        throw err;
      }
    }
  }

  _onAfterRpcMutation(method, args) {
    const mutatingPrefixes = [
      'session/create',
      'session/prompt',
      'session/cancel',
      'session/selectModel',
      'agentPresets/select',
      'permissionPresets/set',
      'session/fork',
      'session/resumeQueue',
      'session/rename',
      'session/delete',
      'workspace/',
      'commands/execute',
      'userQuestions/answer',
      'job/kill',
    ];
    if (method === 'settings/mutate') {
      this._staticCache.fetchedAt = 0;
      this._bumpVersion('global');
      return;
    }
    if (mutatingPrefixes.some((p) => method === p || method.startsWith(p))) {
      this._invalidateSessionList();
      const sid = args?.request?.sessionId || args?.agentId || args?.sessionId || null;
      if (sid && method === 'job/kill') this._jobsCache.delete(sid);
      this._bumpVersion('sessions', ...(sid ? [`session:${sid}`] : []));
    }
  }

  // ── Persistent Multiplexed WebSocket (/api/remote.mux) ─────────────────

  startBackgroundSync() {
    this.reloadConfig();
    this.ensureWsConnected().catch(() => {});
  }

  close() {
    this._closed = true;
    if (this._reconnectTimer) clearTimeout(this._reconnectTimer);
    if (this._followIdleTimer) clearTimeout(this._followIdleTimer);
    for (const waiter of this._changeWaiters) {
      clearTimeout(waiter.timer);
      waiter.resolve({ changed: false, version: this._version, scopes: [] });
    }
    this._changeWaiters.clear();
    if (this._ws) {
      try { this._ws.close(1000); } catch {}
      this._ws = null;
    }
  }

  _scheduleWsReconnect(delayMs) {
    if (this._closed) return;
    if (this._reconnectTimer) clearTimeout(this._reconnectTimer);
    const wait = delayMs ?? this._reconnectDelayMs;
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      this.ensureWsConnected().catch(() => {});
    }, wait);
    if (this._reconnectTimer.unref) this._reconnectTimer.unref();
  }

  async ensureWsConnected() {
    if (this._closed) throw new DshError('Client closed', 'dsh/closed');
    if (this._ws && this._ws.readyState === WebSocket.OPEN && this._eventsClientId) {
      return;
    }
    if (this._wsConnectPromise) return this._wsConnectPromise;

    this._wsConnectPromise = this._connectWsInternal().finally(() => {
      this._wsConnectPromise = null;
    });
    return this._wsConnectPromise;
  }

  async _connectWsInternal() {
    this.reloadConfig();
    if (!this._token) {
      this._wsState = 'offline';
      this._wsLastError = '未找到登录令牌（~/.maoqiyu/host.json 与 ~/.dshctl/host.json 均不存在且未设 DSH_TOKEN）';
      this._scheduleWsReconnect(5000);
      throw this._authError();
    }

    this._wsState = 'connecting';
    let cookie;
    try {
      cookie = await this._exchangeToken('answer');
    } catch (err) {
      this._wsState = 'offline';
      this._wsLastError = err.message;
      this._reconnectDelayMs = Math.min(this._reconnectDelayMs * 1.5, 15000);
      this._scheduleWsReconnect();
      throw err;
    }

    const u = new URL(this.base);
    const wsProto = u.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${wsProto}//${u.host}${u.pathname.replace(/\/+$/, '')}/api/remote.mux`;

    await new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl, {
        headers: { Cookie: cookie },
        handshakeTimeout: 10000,
      });

      let settled = false;
      const done = (fn, val) => {
        if (!settled) {
          settled = true;
          fn(val);
        }
      };

      ws.once('open', () => {
        this._ws = ws;
        this._wsCookie = cookie;
        this._wsState = 'connected';
        this._wsLastError = null;
        this._reconnectDelayMs = 1500;
        done(resolve);
      });

      ws.once('error', (err) => {
        this._wsState = 'offline';
        this._wsLastError = err.message;
        done(reject, this._cannotConnectError(err.message));
      });

      ws.on('message', (raw) => this._handleWsMessage(raw));

      ws.on('close', () => {
        if (this._ws === ws) {
          this._ws = null;
          this._wsCookie = null;
          this._eventsClientId = null;
          this._eventsStreamId = null;
          this._wsFollowStreamId = null;
          this._sessionControlStreamId = null;
          this._wsReadyAt = 0;
          this._pendingApprovals.clear();
          this._pendingQuestions.clear();
          this._wsState = 'disconnected';
          if (this._follow) {
            this._follow.streamId = null;
            this._follow.ready = false;
          }
          // Reject any pending ephemeral streams
          for (const [, handler] of this._streams) {
            try { handler({ type: 'closed' }); } catch {}
          }
          this._streams.clear();
          this._bumpVersion('connection');
          this._scheduleWsReconnect(2000);
        }
      });
    });

    // Open persistent $events, workspace/follow, and session/control streams over this single mux
    await this._openEventsStream();
    this._openWorkspaceFollowStream();
    this._openSessionControlStream();
    // Auto-reattach recently active session/follow stream after reconnect
    if (this._follow && Date.now() - this._follow.lastAccessAt < 60_000) {
      const sid = this._follow.sessionId;
      this._follow = null;
      this.ensureSessionFollowed(sid, { waitReadyMs: 0 }).catch(() => {});
    }
    this._bumpVersion('connection');
  }

  _wsSend(obj) {
    if (!this._ws || this._ws.readyState !== WebSocket.OPEN) {
      throw new DshError('DSH WebSocket 尚未连接', 'dsh/ws-disconnected');
    }
    this._ws.send(JSON.stringify(obj));
  }

  _handleWsMessage(raw) {
    let msg;
    try {
      msg = JSON.parse(raw.toString('utf-8'));
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;
    this._stats.wsFrames += 1;
    const sid = msg.streamId;
    const handler = this._streams.get(sid);
    if (handler) {
      try {
        handler(msg);
      } catch {
        // isolate stream listener failures
      }
    }
  }

  _openEventsStream() {
    return new Promise((resolve, reject) => {
      const streamId = crypto.randomUUID();
      this._eventsStreamId = streamId;
      let resolved = false;
      const timer = setTimeout(() => {
        if (!resolved) {
          resolved = true;
          reject(new DshError('等待 $events ready 超时', 'dsh/events-timeout'));
        }
      }, 10000);

      this._streams.set(streamId, (msg) => {
        if (msg.type === 'item') {
          const frame = msg.value;
          if (!frame || typeof frame !== 'object') return;
          if (frame.type === 'ready') {
            this._eventsClientId = frame.clientId || null;
            this._hostInfo = frame.host || null;
            this._wsReadyAt = Date.now();
            if (!resolved) {
              resolved = true;
              clearTimeout(timer);
              resolve();
            }
            return;
          }
          this._onEventFrame(frame);
        } else if (msg.type === 'error' || msg.type === 'end' || msg.type === 'closed') {
          this._streams.delete(streamId);
          if (!resolved) {
            resolved = true;
            clearTimeout(timer);
            const detail = msg.error ? `${msg.error.code}: ${msg.error.message}` : msg.type;
            reject(new DshError(`$events 流异常: ${detail}`, 'dsh/events-error'));
          }
        }
      });

      this._wsSend({
        type: 'open',
        streamId,
        endpoint: '$events',
        payload: { args: {} },
      });
    });
  }

  _onEventFrame(frame) {
    if (frame.type === 'waterfall') {
      const evName = frame.event;
      const eventId = frame.eventId;
      const sessionId = frame.agentId;
      const req = frame.request || {};
      const now = new Date().toISOString();

      if (evName === 'approval/request' && eventId) {
        this._pendingApprovals.set(eventId, {
          eventId,
          sessionId,
          toolName: req.toolName || null,
          callId: req.callId || null,
          reason: req.reason || null,
          request: req,
          receivedAt: now,
        });
        this._bumpVersion('interactions', ...(sessionId ? [`session:${sessionId}`] : []));
      } else if (evName === 'user-questions/request' && eventId) {
        this._pendingQuestions.set(eventId, {
          eventId,
          sessionId,
          callId: req.callId || null,
          questions: Array.isArray(req.questions) ? req.questions : [],
          timeoutId: req.timeoutId || null,
          receivedAt: now,
        });
        this._bumpVersion('interactions', ...(sessionId ? [`session:${sessionId}`] : []));
      }
      return;
    }

    if (frame.type === 'cancel') {
      const eventId = frame.eventId;
      if (eventId) {
        const a = this._pendingApprovals.get(eventId);
        const q = this._pendingQuestions.get(eventId);
        this._pendingApprovals.delete(eventId);
        this._pendingQuestions.delete(eventId);
        const sid = a?.sessionId || q?.sessionId || null;
        this._bumpVersion('interactions', ...(sid ? [`session:${sid}`] : []));
      }
      return;
    }

    if (frame.type === 'emit') {
      this._recentEvents.push({
        event: frame.event,
        args: frame.args,
        at: Date.now(),
      });
      if (this._recentEvents.length > 50) {
        this._recentEvents.shift();
      }
      this._invalidateSessionList();
      this._bumpVersion('sessions');
    }
  }

  _openWorkspaceFollowStream() {
    const streamId = crypto.randomUUID();
    this._wsFollowStreamId = streamId;
    this._streams.set(streamId, (msg) => {
      if (msg.type === 'item') {
        this._applyWorkspaceFrame(msg.value);
      } else if (msg.type === 'error' || msg.type === 'end' || msg.type === 'closed') {
        this._streams.delete(streamId);
      }
    });
    try {
      this._wsSend({
        type: 'open',
        streamId,
        endpoint: 'workspace/follow',
        payload: { args: {} },
      });
    } catch {
      this._streams.delete(streamId);
    }
  }

  _applyWorkspaceBaseline(baseline) {
    if (!baseline || typeof baseline !== 'object') return;
    this._workspaces.clear();
    this._workspaceOrder = [];
    this._environments.clear();
    this._archivedSessions.clear();
    this._pinnedSessions = [];

    for (const item of baseline.items || []) {
      if (item && item.workspaceId) {
        this._workspaces.set(item.workspaceId, item);
        this._workspaceOrder.push(item.workspaceId);
      }
    }
    if (Array.isArray(baseline.environments)) {
      this.capabilities.multiRootWorkspace = true;
      for (const env of baseline.environments) {
        if (env && env.environmentId) {
          this._environments.set(env.environmentId, env);
        }
      }
    }
    for (const sid of baseline.archivedSessionIds || []) {
      this._archivedSessions.add(sid);
    }
    if (Array.isArray(baseline.pinnedSessionIds)) {
      this._pinnedSessions = [...baseline.pinnedSessionIds];
    }
    this._workspacesReady = true;
  }

  _applyWorkspaceFrame(frame) {
    if (!frame || typeof frame !== 'object') return;
    switch (frame.type) {
      case 'baseline':
      case 'replace':
        this._applyWorkspaceBaseline(frame.value);
        break;
      case 'workspace':
      case 'upsert':
        if (frame.workspace?.workspaceId) {
          const id = frame.workspace.workspaceId;
          if (!this._workspaces.has(id)) this._workspaceOrder.push(id);
          this._workspaces.set(id, frame.workspace);
        }
        break;
      case 'workspaceRemoved':
      case 'remove': {
        const id = frame.workspaceId;
        if (id) {
          this._workspaces.delete(id);
          this._workspaceOrder = this._workspaceOrder.filter((x) => x !== id);
        }
        break;
      }
      case 'order':
        if (Array.isArray(frame.workspaceIds)) {
          this._workspaceOrder = [...frame.workspaceIds];
        }
        break;
      case 'archived':
        if (Array.isArray(frame.archivedSessionIds)) {
          this._archivedSessions = new Set(frame.archivedSessionIds);
        }
        break;
      case 'pinned':
        if (Array.isArray(frame.pinnedSessionIds)) {
          this._pinnedSessions = [...frame.pinnedSessionIds];
        }
        break;
      case 'environment':
        if (frame.environment?.environmentId) {
          this.capabilities.multiRootWorkspace = true;
          this._environments.set(frame.environment.environmentId, frame.environment);
        }
        break;
      case 'environmentRemoved':
        if (frame.environmentId) {
          this._environments.delete(frame.environmentId);
        }
        break;
      default:
        break;
    }
    this._invalidateSessionList();
    this._bumpVersion('workspaces', 'sessions');
  }

  // ── Persistent session/control Stream (DSH 0.4+ Host-wide projections) ──

  _openSessionControlStream() {
    if (this.capabilities.sessionControl === false) return;
    const streamId = crypto.randomUUID();
    this._sessionControlStreamId = streamId;
    this._streams.set(streamId, (msg) => {
      if (msg.type === 'item') {
        this._applySessionControlFrame(msg.value);
      } else if (msg.type === 'error') {
        this._streams.delete(streamId);
        if (this._sessionControlStreamId === streamId) this._sessionControlStreamId = null;
        const code = msg.error?.code || '';
        const text = String(msg.error?.message || '');
        if (code === 'gateway/unknown-endpoint' || text.includes('unknown-endpoint') || text.includes('not found')) {
          this.capabilities.sessionControl = false;
        }
      } else if (msg.type === 'end' || msg.type === 'closed') {
        this._streams.delete(streamId);
        if (this._sessionControlStreamId === streamId) this._sessionControlStreamId = null;
      }
    });
    try {
      this._wsSend({
        type: 'open',
        streamId,
        endpoint: 'session/control',
        payload: { args: {} },
      });
    } catch {
      this._streams.delete(streamId);
      if (this._sessionControlStreamId === streamId) this._sessionControlStreamId = null;
    }
  }

  _applySessionControlFrame(frame) {
    if (!frame || typeof frame !== 'object') return;
    if (frame.type === 'baseline' && frame.value?.projections) {
      this.capabilities.sessionControl = true;
      this._liveProjections.clear();
      for (const [sid, proj] of Object.entries(frame.value.projections)) {
        if (proj && typeof proj === 'object') {
          this._liveProjections.set(sid, {
            asOfSeq: proj.asOfSeq ?? -1,
            values: { ...(proj.values || {}) },
          });
        }
      }
      this._bumpVersion('sessions');
      return;
    }
    if (frame.type === 'projection' && frame.sessionId && frame.changes) {
      this.capabilities.sessionControl = true;
      const sid = frame.sessionId;
      const cur = this._liveProjections.get(sid) || { asOfSeq: -1, values: {} };
      const nextValues = { ...cur.values };
      for (const [k, v] of Object.entries(frame.changes)) {
        if (v === undefined) delete nextValues[k];
        else nextValues[k] = v;
      }
      this._liveProjections.set(sid, {
        asOfSeq: typeof frame.seq === 'number' ? Math.max(cur.asOfSeq, frame.seq) : cur.asOfSeq,
        values: nextValues,
      });
      this._invalidateSessionList();
      this._bumpVersion('sessions', `session:${sid}`);
    }
  }

  // ── On-Demand session/follow Live Stream Cache (Zero-Polling Detail) ───

  _stopSessionFollow() {
    if (this._followIdleTimer) {
      clearTimeout(this._followIdleTimer);
      this._followIdleTimer = null;
    }
    if (!this._follow) return;
    const prev = this._follow;
    this._follow = null;
    if (prev.streamId) {
      this._streams.delete(prev.streamId);
      try {
        if (this._ws && this._ws.readyState === WebSocket.OPEN) {
          this._wsSend({ type: 'cancel', streamId: prev.streamId });
        }
      } catch {}
    }
  }

  _touchFollowIdleTimer() {
    if (this._followIdleTimer) clearTimeout(this._followIdleTimer);
    this._followIdleTimer = setTimeout(() => {
      if (this._follow && Date.now() - this._follow.lastAccessAt >= 115_000) {
        this._stopSessionFollow();
      }
    }, 120_000);
    if (this._followIdleTimer.unref) this._followIdleTimer.unref();
  }

  /** Attach a persistent session/follow stream for one active UI session on /api/remote.mux. */
  async ensureSessionFollowed(sessionId, { maxMessages = 160, waitReadyMs = 2500 } = {}) {
    if (!sessionId || this.capabilities.sessionFollow === false) return null;
    try {
      await this.ensureWsConnected();
    } catch {
      return null;
    }

    if (this._follow && this._follow.sessionId === sessionId && this._follow.streamId) {
      this._follow.lastAccessAt = Date.now();
      this._touchFollowIdleTimer();
      if (!this._follow.ready && this._follow.readyPromise && waitReadyMs > 0) {
        await Promise.race([
          this._follow.readyPromise,
          new Promise((r) => setTimeout(r, waitReadyMs)),
        ]);
      }
      return this._follow?.ready ? this._follow : null;
    }

    this._stopSessionFollow();

    const streamId = crypto.randomUUID();
    let resolveReady;
    const readyPromise = new Promise((r) => { resolveReady = r; });
    const followState = {
      sessionId,
      streamId,
      ready: false,
      readyPromise,
      recordsBySeq: new Map(),
      cursor: -1,
      projections: null,
      liveAssistant: null, // { attemptId, text, thinking, tools, streaming: true }
      lastAccessAt: Date.now(),
    };
    this._follow = followState;
    this._touchFollowIdleTimer();

    this._streams.set(streamId, (msg) => {
      if (this._follow !== followState) return;
      if (msg.type === 'item') {
        const becameReady = this._applyFollowFrame(followState, msg.value);
        if (becameReady && resolveReady) {
          resolveReady(true);
          resolveReady = null;
        }
      } else if (msg.type === 'error') {
        this._streams.delete(streamId);
        if (this._follow === followState) this._follow = null;
        const code = msg.error?.code || '';
        const text = String(msg.error?.message || '');
        if (code === 'gateway/unknown-endpoint' || text.includes('unknown-endpoint') || text.includes('not found')) {
          this.capabilities.sessionFollow = false;
        }
        if (resolveReady) { resolveReady(false); resolveReady = null; }
      } else if (msg.type === 'end' || msg.type === 'closed') {
        this._streams.delete(streamId);
        if (this._follow === followState) {
          followState.streamId = null;
          followState.ready = false;
        }
        if (resolveReady) { resolveReady(false); resolveReady = null; }
      }
    });

    try {
      this._wsSend({
        type: 'open',
        streamId,
        endpoint: 'session/follow',
        payload: {
          args: {
            request: {
              address: { kind: 'session', sessionId },
              activate: false,
              assistantStream: true,
              maxMessages,
            },
          },
        },
      });
    } catch {
      this._streams.delete(streamId);
      if (this._follow === followState) this._follow = null;
      if (resolveReady) { resolveReady(false); resolveReady = null; }
      return null;
    }

    if (waitReadyMs > 0) {
      await Promise.race([
        readyPromise,
        new Promise((r) => setTimeout(r, waitReadyMs)),
      ]);
    }
    return followState.ready ? followState : null;
  }

  _applyFollowFrame(followState, frame) {
    if (!frame || typeof frame !== 'object') return false;
    const sid = followState.sessionId;

    // 1. Opening snapshot baseline
    if (frame.type === 'snapshot') {
      this.capabilities.sessionFollow = true;
      this._stats.followSnapshots += 1;
      followState.recordsBySeq.clear();
      const recs = Array.isArray(frame.records) ? frame.records : [];
      let maxSeq = typeof frame.cursor === 'number' ? frame.cursor : -1;
      for (const rec of recs) {
        const seq = rec?.event?.seq;
        if (typeof seq === 'number') {
          followState.recordsBySeq.set(seq, rec);
          if (seq > maxSeq) maxSeq = seq;
        }
      }
      followState.cursor = maxSeq;
      if (frame.projections?.values) {
        followState.projections = frame.projections;
        this._liveProjections.set(sid, {
          asOfSeq: frame.projections.asOfSeq ?? maxSeq,
          values: { ...frame.projections.values },
        });
      }
      const active = frame.assistantStream?.activeAttempt;
      if (active) {
        const extracted = extractCompactStreamText(active.stream);
        followState.liveAssistant = {
          attemptId: active.attemptId || null,
          text: extracted.text,
          thinking: extracted.thinking,
          tools: extracted.tools,
          streaming: true,
        };
      } else {
        followState.liveAssistant = null;
      }
      const wasReady = followState.ready;
      followState.ready = true;
      this._bumpVersion(`session:${sid}`);
      return !wasReady;
    }

    // 2. Live streaming assistant chunks (token-by-token!)
    if (frame.type === 'assistant-stream' && frame.frame) {
      const af = frame.frame;
      this._stats.followLiveChunks += 1;
      if (af.type === 'start') {
        followState.liveAssistant = {
          attemptId: af.attemptId || null,
          text: '',
          thinking: '',
          tools: [],
          streaming: true,
        };
        this._invalidateSessionList();
        this._bumpVersion('sessions', `session:${sid}`);
      } else if (af.type === 'chunk' && af.chunk) {
        if (!followState.liveAssistant || (af.attemptId && followState.liveAssistant.attemptId !== af.attemptId)) {
          followState.liveAssistant = {
            attemptId: af.attemptId || null,
            text: '',
            thinking: '',
            tools: [],
            streaming: true,
          };
        }
        const ch = af.chunk;
        if (ch.type === 'text-delta' && typeof ch.text === 'string') {
          followState.liveAssistant.text += ch.text;
        } else if (ch.type === 'reasoning-delta' && typeof ch.text === 'string') {
          followState.liveAssistant.thinking += ch.text;
        } else if (ch.type === 'tool-call-delta' && ch.name) {
          const exists = followState.liveAssistant.tools.some((t) => (ch.id && t.id === ch.id) || t.name === ch.name);
          if (!exists) followState.liveAssistant.tools.push({ id: ch.id || null, name: ch.name });
        }
        this._bumpVersion(`session:${sid}`);
      } else if (af.type === 'end') {
        followState.liveAssistant = null;
        this._bumpVersion(`session:${sid}`);
      }
      return false;
    }

    // 3. Durable appended session record
    if (frame.event && typeof frame.event === 'object') {
      const seq = frame.event.seq;
      if (typeof seq === 'number') {
        followState.recordsBySeq.set(seq, frame);
        if (seq > followState.cursor) followState.cursor = seq;
        // Trim oldest entries in memory window to prevent unbounded growth
        if (followState.recordsBySeq.size > 600) {
          const keys = [...followState.recordsBySeq.keys()].sort((a, b) => a - b);
          for (const k of keys.slice(0, keys.length - 450)) {
            followState.recordsBySeq.delete(k);
          }
        }
      }
      const evType = frame.event.type;
      if (evType === 'assistant/message' || evType === 'turn/end') {
        followState.liveAssistant = null;
      }
      if (evType === 'turn/start' || evType === 'turn/end' || evType === 'user/message') {
        this._invalidateSessionList();
        this._bumpVersion('sessions', `session:${sid}`);
      } else {
        this._bumpVersion(`session:${sid}`);
      }
    }
    return false;
  }

  /** Open an ephemeral stream on the persistent WS mux and collect items until end or stop condition. */
  async collectStream(endpoint, args = {}, { timeoutMs = 15000, stopWhen = null, maxItems = 200 } = {}) {
    await this.ensureWsConnected();
    return new Promise((resolve, reject) => {
      const streamId = crypto.randomUUID();
      const items = [];
      let finished = false;

      const finish = (fn, val) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        this._streams.delete(streamId);
        try {
          if (this._ws && this._ws.readyState === WebSocket.OPEN) {
            this._wsSend({ type: 'cancel', streamId });
          }
        } catch {}
        fn(val);
      };

      const timer = setTimeout(() => {
        finish(resolve, { items, timedOut: true });
      }, timeoutMs);

      this._streams.set(streamId, (msg) => {
        if (msg.type === 'item') {
          items.push(msg.value);
          if (items.length >= maxItems || (stopWhen && stopWhen(msg.value, items))) {
            finish(resolve, { items, timedOut: false });
          }
        } else if (msg.type === 'end') {
          finish(resolve, { items, timedOut: false });
        } else if (msg.type === 'error') {
          const e = msg.error || {};
          finish(reject, new DshError(
            `${endpoint}: ${e.code || 'stream-error'}: ${e.message || ''}`,
            e.code || 'dsh/stream-error',
            e.details,
          ));
        } else if (msg.type === 'closed') {
          finish(reject, new DshError(`${endpoint}: WebSocket 连接已关闭`, 'dsh/ws-closed'));
        }
      });

      try {
        this._wsSend({
          type: 'open',
          streamId,
          endpoint,
          payload: { args },
        });
      } catch (err) {
        finish(reject, err);
      }
    });
  }

  // ── High-Level Adaptive DSH Operations (0.3 & 0.4) ─────────────────────

  async ensureWorkspacesLoaded(waitMs = 3000) {
    try {
      await this.ensureWsConnected();
    } catch {
      return false;
    }
    const deadline = Date.now() + waitMs;
    while (!this._workspacesReady && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 40));
    }
    return this._workspacesReady;
  }

  getWorkspaces() {
    const ordered = [];
    const seen = new Set();
    for (const id of this._workspaceOrder) {
      const ws = this._workspaces.get(id);
      if (ws) {
        ordered.push(this._enrichWorkspace(ws));
        seen.add(id);
      }
    }
    for (const [id, ws] of this._workspaces) {
      if (!seen.has(id)) ordered.push(this._enrichWorkspace(ws));
    }
    return {
      workspaces: ordered,
      archivedSessionIds: [...this._archivedSessions],
      pinnedSessionIds: [...this._pinnedSessions],
      multiRootSupported: this.capabilities.multiRootWorkspace,
    };
  }

  _enrichWorkspace(ws) {
    const env = ws.defaultEnvironmentId ? this._environments.get(ws.defaultEnvironmentId) : null;
    const directories = env && Array.isArray(env.resources)
      ? env.resources.filter((r) => r && r.kind === 'dir' && r.path).map((r) => r.path)
      : (ws.path ? [ws.path] : []);
    return {
      workspaceId: ws.workspaceId,
      title: ws.title || path.basename(ws.path || '') || ws.workspaceId,
      path: ws.path,
      directories,
      defaultEnvironmentId: ws.defaultEnvironmentId || null,
      sessionIds: Array.isArray(ws.sessionIds) ? ws.sessionIds : [],
      sessionCount: Array.isArray(ws.sessionIds) ? ws.sessionIds.length : 0,
      createdAt: ws.createdAt || null,
      updatedAt: ws.updatedAt || null,
    };
  }

  matchWorkspaceForPath(dirPath) {
    const target = canonicalLocalPath(dirPath);
    for (const ws of this.getWorkspaces().workspaces) {
      for (const dir of ws.directories) {
        if (canonicalLocalPath(dir) === target) {
          return ws;
        }
      }
    }
    return null;
  }

  getLiveInteractions(sessionId = null) {
    const approvals = [];
    for (const item of this._pendingApprovals.values()) {
      if (!sessionId || item.sessionId === sessionId) {
        approvals.push({
          kind: 'approval',
          source: 'live',
          eventId: item.eventId,
          sessionId: item.sessionId,
          toolName: item.toolName,
          callId: item.callId,
          reason: item.reason,
          receivedAt: item.receivedAt,
        });
      }
    }
    const questions = [];
    for (const item of this._pendingQuestions.values()) {
      if (!sessionId || item.sessionId === sessionId) {
        questions.push({
          kind: 'question',
          source: 'live',
          eventId: item.eventId,
          sessionId: item.sessionId,
          callId: item.callId,
          questions: item.questions,
          receivedAt: item.receivedAt,
        });
      }
    }
    return { approvals, questions };
  }

  async getPendingInteractions(sessionId = null) {
    await this.ensureWsConnected().catch(() => {});
    // Only wait briefly right after initial WS handshake for waterfall replay; 0ms steady-state!
    if (
      this._wsState === 'connected'
      && this._wsReadyAt > 0
      && (Date.now() - this._wsReadyAt) < 200
      && this._pendingApprovals.size === 0
      && this._pendingQuestions.size === 0
    ) {
      await new Promise((r) => setTimeout(r, 80));
    }
    const live = this.getLiveInteractions(sessionId);

    // Inspect continued (timed-out foreground) questions: prefer in-memory projections (0 HTTP RPC!)
    const continuedQuestions = [];
    if (sessionId) {
      let projValues = this._liveProjections.get(sessionId)?.values
        || (this._follow?.sessionId === sessionId ? this._follow.projections?.values : null)
        || null;
      if (projValues) {
        this._stats.cacheHits += 1;
      } else {
        try {
          const proj = await this.rpc('session/projections', { request: { sessionId } });
          projValues = proj?.values || null;
        } catch {
          projValues = null;
        }
      }
      const active = projValues?.userQuestions?.active || [];
      for (const q of active) {
        if (!q || typeof q !== 'object') continue;
        const alreadyLive = live.questions.some((lq) => lq.callId && lq.callId === q.callId);
        if (!alreadyLive) {
          continuedQuestions.push({
            kind: 'question',
            source: q.state === 'continued' ? 'continued' : 'projection',
            callId: q.callId,
            sessionId,
            state: q.state,
            questions: q.questions || [],
          });
        }
      }
    }

    return {
      wsConnected: this._wsState === 'connected',
      approvals: live.approvals,
      questions: [...live.questions, ...continuedQuestions],
    };
  }

  /** Answer a live approval/request via $events/result using the WS peer cookie. */
  async answerApproval(sessionId, eventId, decision) {
    if (decision !== 'allowed-once' && decision !== 'rejected') {
      throw new DshError('decision 必须为 allowed-once 或 rejected', 'dsh/invalid-arg');
    }
    await this.ensureWsConnected();
    let pending = this._pendingApprovals.get(eventId);
    if (!pending) {
      await new Promise((r) => setTimeout(r, 250));
      pending = this._pendingApprovals.get(eventId);
    }
    if (!pending) {
      throw new DshError(
        `找不到待审批项 eventId=${eventId}（可能已由 DSH 界面处理或超时）。请刷新待审批列表。`,
        'dsh/approval-not-found',
      );
    }
    if (sessionId && pending.sessionId !== sessionId) {
      throw new DshError(
        `eventId=${eventId} 属于会话 ${pending.sessionId}，而非 ${sessionId}`,
        'dsh/session-mismatch',
      );
    }
    await this._rpcWithCookie(
      '$events/result',
      {
        clientId: this._eventsClientId,
        eventId,
        outcome: { kind: 'result', value: decision },
      },
      this._wsCookie,
      30000,
    );
    this._pendingApprovals.delete(eventId);
    this._bumpVersion('interactions', `session:${pending.sessionId}`);
    return { ok: true, eventId, sessionId: pending.sessionId, decision };
  }

  /**
   * Answer a user-questions/request (generic question, plan-review, or CUA approval card).
   * Supports both live blocking ($events/result) and continued (userQuestions/answer) questions.
   */
  async answerQuestion({ sessionId, eventId = null, callId = null, answers }) {
    if (!Array.isArray(answers) || answers.length === 0) {
      throw new DshError('answers 必须是非空数组，每项含 { id, selected, custom? }', 'dsh/invalid-arg');
    }
    const normalized = answers.map((a) => ({
      id: String(a.id),
      selected: Array.isArray(a.selected) ? a.selected.map(String) : [],
      ...(a.custom !== undefined && a.custom !== '' ? { custom: String(a.custom) } : {}),
    }));

    await this.ensureWsConnected();

    // Try matching live $events waterfall first (by eventId or callId)
    let live = eventId ? this._pendingQuestions.get(eventId) : null;
    if (!live && callId) {
      for (const q of this._pendingQuestions.values()) {
        if (q.callId === callId && (!sessionId || q.sessionId === sessionId)) {
          live = q;
          break;
        }
      }
    }

    if (live) {
      await this._rpcWithCookie(
        '$events/result',
        {
          clientId: this._eventsClientId,
          eventId: live.eventId,
          outcome: { kind: 'result', value: { answers: normalized } },
        },
        this._wsCookie,
        30000,
      );
      this._pendingQuestions.delete(live.eventId);
      this._bumpVersion('interactions', `session:${live.sessionId}`);
      return { ok: true, mode: 'live-event', eventId: live.eventId, sessionId: live.sessionId };
    }

    // Fallback: continued timed question via userQuestions/answer RPC
    if (sessionId && callId) {
      const accepted = await this.rpc('userQuestions/answer', {
        agentId: sessionId,
        callId,
        answer: { answers: normalized },
      });
      if (!accepted) {
        throw new DshError(
          `问题 callId=${callId} 已关闭或不可再回答`,
          'dsh/question-closed',
        );
      }
      return { ok: true, mode: 'continued-rpc', callId, sessionId };
    }

    throw new DshError(
      '未找到匹配的待回答问题（可能已由 DSH 界面回答）。请先查询待处理交互获取最新 eventId 或 callId。',
      'dsh/question-not-found',
    );
  }

  async _getStaticCatalogs({ forceRefresh = false } = {}) {
    const now = Date.now();
    if (!forceRefresh && this._staticCache.fetchedAt > 0 && (now - this._staticCache.fetchedAt) < STATIC_CATALOG_TTL_MS) {
      this._stats.cacheHits += 1;
      return this._staticCache;
    }
    const [catalog, presetsRes, permsRes] = await Promise.all([
      this.rpc('models/catalog', {}).catch(() => this._staticCache.catalog),
      this.rpc('agentPresets/list', {}).catch(() => this._staticCache.presets),
      this.rpc('permissionPresets/catalog', {}).catch(() => this._staticCache.perms),
    ]);
    this._staticCache = {
      catalog,
      presets: presetsRes,
      perms: permsRes,
      fetchedAt: Date.now(),
    };
    return this._staticCache;
  }

  async _fetchRawSessionList({ forceRefresh = false, timeoutMs = 10000 } = {}) {
    const now = Date.now();
    const ttl = this.capabilities.sessionControl ? SESSION_LIST_CACHE_TTL_MS : 1200;
    if (!forceRefresh && !this._sessionListCache.dirty && this._sessionListCache.items && (now - this._sessionListCache.fetchedAt) < ttl) {
      this._stats.cacheHits += 1;
      return this._sessionListCache.items;
    }
    const val = await this.rpc('session/list', { _request: {} }, { timeoutMs });
    const items = Array.isArray(val?.items) ? val.items : [];
    this._sessionListCache = {
      items,
      fetchedAt: Date.now(),
      dirty: false,
    };
    return items;
  }

  _formatSessions(rawItems, { workspaceId = null, runningOnly = false, includeArchived = false, limit = 50 } = {}) {
    // Build sessionId -> workspace mapping
    const wsBySession = new Map();
    for (const ws of this.getWorkspaces().workspaces) {
      for (const sid of ws.sessionIds) {
        wsBySession.set(sid, ws);
      }
    }

    const pinnedSet = new Set(this._pinnedSessions);
    const live = this.getLiveInteractions();
    const pendingBySession = new Map();
    for (const a of live.approvals) {
      const cur = pendingBySession.get(a.sessionId) || { approvals: 0, questions: 0 };
      cur.approvals++;
      pendingBySession.set(a.sessionId, cur);
    }
    for (const q of live.questions) {
      const cur = pendingBySession.get(q.sessionId) || { approvals: 0, questions: 0 };
      cur.questions++;
      pendingBySession.set(q.sessionId, cur);
    }

    let items = rawItems.map((s) => {
      const sid = s.sessionId;
      const ws = wsBySession.get(sid) || null;
      const archived = this._archivedSessions.has(sid);
      const pinned = pinnedSet.has(sid);
      const pending = pendingBySession.get(sid) || { approvals: 0, questions: 0 };
      const liveProj = this._liveProjections.get(sid)?.values || null;
      const modelSel = (liveProj && liveProj.modelSelection) || projValue(s, 'modelSelection') || {};
      const model = modelSel.lastUsed || modelSel.next || null;
      const rawTitle = (liveProj && liveProj.title !== undefined ? liveProj.title : projValue(s, 'title')) || '';
      const modeVal = (liveProj && liveProj.agentPreset) || s.agentPreset || projValue(s, 'agentPreset') || null;
      const isStreamingLive = Boolean(this._follow?.sessionId === sid && this._follow?.liveAssistant?.streaming);
      const running = Boolean(s.running || isStreamingLive);
      return {
        sessionId: sid,
        title: String(rawTitle).trim() || '(无标题)',
        state: running ? 'running' : (s.blank ? 'blank' : 'idle'),
        running,
        blank: Boolean(s.blank),
        archived,
        pinned,
        mode: modeVal,
        cwd: s.cwd || null,
        workspaceId: ws?.workspaceId || null,
        workspaceTitle: ws?.title || null,
        parentSessionId: s.parentSessionId || null,
        model: model ? `${model.provider}/${model.model}${model.reasoningEffort ? ` (${model.reasoningEffort})` : ''}` : null,
        modelSelection: model ? {
          provider: model.provider || null,
          model: model.model || null,
          reasoningEffort: model.reasoningEffort || null,
        } : null,
        pendingApprovals: pending.approvals,
        pendingQuestions: pending.questions,
        updatedAt: s.updatedAt || null,
      };
    });

    if (!includeArchived) items = items.filter((s) => !s.archived);
    if (workspaceId) items = items.filter((s) => s.workspaceId === workspaceId);
    if (runningOnly) items = items.filter((s) => s.running);

    items.sort((a, b) => {
      if (a.running !== b.running) return a.running ? -1 : 1;
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      return (b.updatedAt || 0) - (a.updatedAt || 0);
    });

    return {
      total: items.length,
      items: items.slice(0, limit),
    };
  }

  _buildStatusObject(sessions, staticCache) {
    const defModel = staticCache?.catalog?.default || null;
    const presets = staticCache?.presets?.presets || [];
    const defaultMode = presets.find((p) => p.isDefault)?.id || null;
    const runningCount = sessions.filter((s) => s.running).length;
    const live = this.getLiveInteractions();

    return {
      online: true,
      baseUrl: this.base,
      wsState: this._wsState,
      hostHome: this._hostInfo?.home || null,
      bridge: this._bridgeMeta,
      capabilities: {
        ...this.capabilities,
        detectedGeneration: this.capabilities.multiRootWorkspace || this.capabilities.searchStream || this.capabilities.sessionControl
          ? '0.4.x'
          : '0.3.x / auto',
      },
      defaultModel: defModel
        ? {
            provider: defModel.provider,
            model: defModel.model,
            reasoningEffort: defModel.reasoningEffort || null,
          }
        : null,
      defaultMode,
      defaultPermission: staticCache?.perms?.defaultPreset || null,
      counts: {
        sessions: sessions.length,
        running: runningCount,
        workspaces: this._workspaces.size,
        pendingApprovals: live.approvals.length,
        pendingQuestions: live.questions.length,
      },
    };
  }

  async getStatus({ forceRefresh = false } = {}) {
    this._checkBridgeChanged();
    let rawSessions = [];
    let online = false;
    let offlineError = null;
    try {
      rawSessions = await this._fetchRawSessionList({ forceRefresh, timeoutMs: 8000 });
      online = true;
    } catch (err) {
      offlineError = err.message;
    }

    if (!online) {
      return {
        online: false,
        baseUrl: this.base,
        wsState: this._wsState,
        bridge: this._bridgeMeta,
        error: offlineError,
      };
    }

    await this.ensureWorkspacesLoaded(1500);
    const staticCache = await this._getStaticCatalogs({ forceRefresh });
    return this._buildStatusObject(rawSessions, staticCache);
  }

  /** Unified zero-waste snapshot for DSH Console (at most 1 session/list, cached static catalogs, 0ms sleep). */
  async getFastSnapshot(focusSessionId = null, { forceRefresh = false } = {}) {
    this._checkBridgeChanged();
    let rawSessions = [];
    let online = false;
    let offlineError = null;
    try {
      rawSessions = await this._fetchRawSessionList({ forceRefresh, timeoutMs: 8000 });
      online = true;
    } catch (err) {
      offlineError = err.message;
    }

    if (!online) {
      return {
        version: this._version,
        status: {
          online: false,
          baseUrl: this.base,
          wsState: this._wsState,
          bridge: this._bridgeMeta,
          error: offlineError,
        },
        workspaces: [],
        sessions: [],
        pending: { approvals: [], questions: [] },
        focusSessionId,
        fetchedAt: new Date().toISOString(),
      };
    }

    await this.ensureWorkspacesLoaded(1500);
    const [staticCache, pending] = await Promise.all([
      this._getStaticCatalogs({ forceRefresh }),
      this.getPendingInteractions().catch(() => ({ approvals: [], questions: [] })),
    ]);
    const formatted = this._formatSessions(rawSessions, { includeArchived: true, limit: 120 });
    const status = this._buildStatusObject(formatted.items, staticCache);
    const wsData = this.getWorkspaces();
    return {
      version: this._version,
      status,
      workspaces: wsData.workspaces,
      multiRootSupported: wsData.multiRootSupported,
      sessions: formatted.items,
      pending: {
        approvals: pending.approvals,
        questions: pending.questions,
      },
      focusSessionId,
      fetchedAt: new Date().toISOString(),
    };
  }

  async listSessions({ workspaceId = null, runningOnly = false, includeArchived = false, limit = 50, forceRefresh = false } = {}) {
    await this.ensureWorkspacesLoaded(1200);
    const rawItems = await this._fetchRawSessionList({ forceRefresh });
    return this._formatSessions(rawItems, { workspaceId, runningOnly, includeArchived, limit });
  }

  /**
   * Serve session detail from live session/follow WS cache (0 HTTP RPCs!) with graceful fallback.
   */
  async getSessionDetailCached({
    sessionId,
    includeThinking = false,
    includeToolResults = false,
    limit = 100,
    includeJobs = false,
  }) {
    const follow = await this.ensureSessionFollowed(sessionId, {
      maxMessages: Math.max(160, limit * 2),
      waitReadyMs: 2500,
    });

    let history;
    let liveAssistant = null;
    if (follow && follow.sessionId === sessionId && follow.ready) {
      this._stats.cacheHits += 1;
      const sorted = [...follow.recordsBySeq.keys()]
        .sort((a, b) => a - b)
        .map((k) => follow.recordsBySeq.get(k));
      const formatted = sorted
        .map((r) => formatHistoryEntry(r, { includeThinking, includeToolResults }))
        .filter(Boolean);
      const sliced = limit > 0 ? formatted.slice(-limit) : formatted;
      history = {
        sessionId,
        lastSeq: follow.cursor,
        totalEntries: formatted.length,
        entries: sliced,
        source: 'ws-follow',
      };
      if (follow.liveAssistant && (follow.liveAssistant.text || follow.liveAssistant.thinking || follow.liveAssistant.tools?.length)) {
        liveAssistant = {
          streaming: true,
          text: follow.liveAssistant.text || '',
          thinking: includeThinking ? (follow.liveAssistant.thinking || '') : '',
          hasThinking: Boolean(follow.liveAssistant.thinking),
          tools: follow.liveAssistant.tools || [],
        };
      }
    } else {
      history = await this.fetchHistory({ sessionId, limit, includeThinking, includeToolResults });
      history.source = 'http-events';
    }

    const pending = await this.getPendingInteractions(sessionId).catch(() => ({ approvals: [], questions: [] }));

    // TTL-cached jobs: avoid opening an ephemeral job/list WS stream on every idle UI refresh
    let jobs = [];
    const cachedJobs = this._jobsCache.get(sessionId);
    const isSessionRunning = Boolean(liveAssistant?.streaming)
      || Boolean((this._sessionListCache.items || []).find((s) => s.sessionId === sessionId)?.running);
    const jobsFresh = cachedJobs && (Date.now() - cachedJobs.fetchedAt) < (isSessionRunning ? JOBS_CACHE_TTL_MS : 30_000);
    if (jobsFresh && !includeJobs) {
      jobs = cachedJobs.jobs;
    } else if (includeJobs || isSessionRunning || !cachedJobs) {
      try {
        const jRes = await this.listJobs(sessionId);
        jobs = jRes.jobs || [];
        this._jobsCache.set(sessionId, { jobs, fetchedAt: Date.now() });
      } catch {
        jobs = cachedJobs?.jobs || [];
      }
    }

    return {
      version: this._version,
      sessionId,
      history,
      liveAssistant,
      pending,
      jobs,
    };
  }

  async createSession({ cwd = null, workspaceId = null, preset = null } = {}) {
    await this.ensureWorkspacesLoaded(1200);
    const request = {};
    let matchedWorkspace = null;

    if (workspaceId) {
      request.workspaceId = workspaceId;
      matchedWorkspace = this.getWorkspaces().workspaces.find((w) => w.workspaceId === workspaceId) || null;
    } else {
      const targetPath = path.resolve(cwd || process.cwd());
      if (!fs.existsSync(targetPath) || !fs.statSync(targetPath).isDirectory()) {
        throw new DshError(`目录不存在: ${targetPath}`, 'dsh/invalid-cwd');
      }
      matchedWorkspace = this.matchWorkspaceForPath(targetPath);
      if (matchedWorkspace) {
        request.workspaceId = matchedWorkspace.workspaceId;
      } else {
        request.cwd = targetPath;
      }
    }
    if (preset) request.agentPreset = preset;

    const created = await this.rpc('session/create', { request });
    if (!created?.sessionId) {
      throw new DshError('session/create 未返回 sessionId', 'dsh/create-failed');
    }
    return {
      sessionId: created.sessionId,
      mode: created.agentPreset || preset || null,
      workspaceId: matchedWorkspace?.workspaceId || null,
      workspaceTitle: matchedWorkspace?.title || null,
      cwd: matchedWorkspace?.path || request.cwd || null,
    };
  }

  async sendPrompt({ sessionId, text = '', mode = 'queue', imagePaths = [] }) {
    const content = [];
    if (text && text.trim()) {
      content.push({ type: 'text', text });
    }
    for (const imgPath of imagePaths || []) {
      const resolved = path.resolve(imgPath);
      if (!fs.existsSync(resolved)) {
        throw new DshError(`图片文件不存在: ${resolved}`, 'dsh/file-not-found');
      }
      const ext = path.extname(resolved).toLowerCase();
      const mimeMap = {
        '.png': 'image/png',
        '.jpg': 'image/jpeg',
        '.jpeg': 'image/jpeg',
        '.webp': 'image/webp',
        '.gif': 'image/gif',
      };
      const mediaType = mimeMap[ext];
      if (!mediaType) {
        throw new DshError(`不支持的图片格式: ${ext}（支持 png/jpg/webp/gif）`, 'dsh/unsupported-media');
      }
      const data = fs.readFileSync(resolved).toString('base64');
      content.push({
        type: 'image',
        mediaType,
        data,
        name: path.basename(resolved),
      });
    }
    if (content.length === 0) {
      throw new DshError('消息必须包含非空文本或图片附件', 'dsh/empty-prompt');
    }

    const request = {
      requestId: crypto.randomUUID(),
      sessionId,
      mode,
      content,
    };
    if (this._tz) request.clientTimeZone = this._tz;

    let res;
    try {
      res = await this.rpc('session/prompt', { request });
    } catch (err) {
      if (this._tz && String(err.message).includes('clientTimeZone')) {
        delete request.clientTimeZone;
        res = await this.rpc('session/prompt', { request });
      } else {
        throw err;
      }
    }
    if (!res?.accepted) {
      throw new DshError('消息未被 Host 接受', 'dsh/not-accepted');
    }
    return { accepted: true, sessionId, mode, attachmentCount: (imagePaths || []).length };
  }

  /**
   * Wait for a session using DSH's native server-side session/wait RPC (zero 1s HTTP polling!).
   * Chunks into <= 25s server-side waits so total timeout can be long without single-request hangs.
   */
  async waitSession({ sessionId, timeoutSeconds = 60, afterSeq = undefined, maxMessages = 30 }) {
    const deadline = Date.now() + Math.max(1, timeoutSeconds) * 1000;
    const startMs = Date.now();
    let lastWait = null;

    while (Date.now() < deadline) {
      const sliceMs = Math.min(25000, Math.max(1000, deadline - Date.now()));
      const req = {
        sessionId,
        timeoutMs: sliceMs,
        maxMessages,
      };
      if (afterSeq !== undefined && afterSeq !== null) req.afterSeq = afterSeq;

      const res = await this.rpc('session/wait', { request: req }, { timeoutMs: sliceMs + 15000 });
      this.capabilities.sessionWait = true;
      lastWait = res;

      if (res?.reason === 'input-required') {
        break;
      }
      if (res?.reason === 'idle') {
        const cur = res?.state?.cursor;
        // Guard against tiny race immediately after session/prompt before worker loop begins
        if (afterSeq !== undefined && afterSeq !== null && typeof cur === 'number' && cur <= afterSeq && Date.now() - startMs < 2500) {
          await new Promise((r) => setTimeout(r, 300));
          continue;
        }
        break;
      }
    }

    const reason = lastWait?.reason || 'timeout';
    const state = lastWait?.state || {};
    const rawRecords = lastWait?.output?.records || [];
    // session/wait returns assistant records newest-first; reverse to chronological order
    const chronological = [...rawRecords].reverse();
    const messages = chronological
      .map((r) => formatHistoryEntry(r, { includeThinking: false, includeToolResults: false }))
      .filter(Boolean);

    const pending = reason === 'input-required' || (state.pendingInput && state.pendingInput.length > 0)
      ? await this.getPendingInteractions(sessionId)
      : { approvals: [], questions: [] };

    return {
      sessionId,
      reason,
      cursor: state.cursor ?? null,
      running: Boolean(state.running),
      pendingInputTypes: state.pendingInput || [],
      pendingApprovals: pending.approvals,
      pendingQuestions: pending.questions,
      truncated: Boolean(lastWait?.output?.truncated),
      messages,
    };
  }

  async fetchHistory({ sessionId, sinceSeq = -1, limit = 50, includeThinking = false, includeToolResults = false }) {
    const address = { kind: 'session', sessionId };
    let records = [];
    let beforeSeq = undefined;

    for (let page = 0; page < 40; page++) {
      const req = { address, maxMessages: 250 };
      if (beforeSeq !== undefined) req.beforeSeq = beforeSeq;
      const val = await this.rpc('session/events', { request: req });
      const batch = val?.records || [];
      if (batch.length === 0) break;
      records = batch.concat(records);
      const firstSeq = batch[0]?.event?.seq;
      if (firstSeq === undefined || !val?.hasMore) break;
      if (firstSeq <= sinceSeq + 1) break;
      if (beforeSeq !== undefined && firstSeq >= beforeSeq) break;
      beforeSeq = firstSeq;
      if (sinceSeq < 0 && records.length >= limit * 4) break;
    }

    const bySeq = new Map();
    for (const r of records) {
      const seq = r?.event?.seq;
      if (typeof seq === 'number' && seq > sinceSeq) {
        bySeq.set(seq, r);
      }
    }
    const sorted = [...bySeq.keys()].sort((a, b) => a - b).map((k) => bySeq.get(k));
    const formatted = sorted
      .map((r) => formatHistoryEntry(r, { includeThinking, includeToolResults }))
      .filter(Boolean);

    const sliced = limit > 0 ? formatted.slice(-limit) : formatted;
    const lastSeq = sorted.length ? sorted[sorted.length - 1]?.event?.seq : sinceSeq;

    return {
      sessionId,
      lastSeq,
      totalEntries: formatted.length,
      entries: sliced,
    };
  }

  /** Adaptive full-text search: tries DSH 0.4 session/searchStream first, falls back to 0.3 session/search. */
  async searchSessions({ query, archived = 'exclude', expanded = false }) {
    if (!query || !query.trim()) {
      throw new DshError('搜索关键词不能为空', 'dsh/invalid-arg');
    }

    if (this.capabilities.searchStream !== false) {
      try {
        const { items: frames } = await this.collectStream(
          'session/searchStream',
          { request: { query, archived, expanded } },
          { timeoutMs: 12000, stopWhen: (f) => f?.type === 'done' },
        );
        this.capabilities.searchStream = true;
        const hits = [];
        let done = { hasMore: false, available: true, complete: true };
        for (const f of frames) {
          if (f?.type === 'matches' && Array.isArray(f.items)) {
            hits.push(...f.items);
          } else if (f?.type === 'done') {
            done = {
              hasMore: Boolean(f.hasMore),
              available: f.available !== false,
              complete: f.complete !== false,
            };
          }
        }
        return { protocol: 'v0.4-stream', query, ...done, items: hits };
      } catch (err) {
        const msg = String(err.message || '');
        if (err.code === 'gateway/unknown-endpoint' || msg.includes('unknown-endpoint') || msg.includes('404') || msg.includes('not found')) {
          this.capabilities.searchStream = false;
        } else {
          throw err;
        }
      }
    }

    // DSH 0.3.x unary fallback
    const val = await this.rpc('session/search', { request: { query } });
    return {
      protocol: 'v0.3-unary',
      query,
      hasMore: Boolean(val?.hasMore),
      available: true,
      complete: true,
      items: Array.isArray(val?.items) ? val.items : [],
    };
  }

  async listJobs(sessionId) {
    const { items } = await this.collectStream(
      'job/list',
      { request: { sessionId } },
      {
        timeoutMs: 2500,
        stopWhen: (f) => f?.type === 'rows' || f?.type === 'baseline' || f?.type === 'snapshot' || Array.isArray(f?.jobs),
        maxItems: 5,
      },
    );
    const jobs = [];
    for (const f of items) {
      if (Array.isArray(f?.jobs)) jobs.push(...f.jobs);
      else if (Array.isArray(f?.items)) jobs.push(...f.items);
      else if (f?.value && Array.isArray(f.value.items)) jobs.push(...f.value.items);
      else if (f?.job) jobs.push(f.job);
    }
    return { sessionId, jobs };
  }

  async tailJob(sessionId, jobId, offset = 0) {
    const { items } = await this.collectStream(
      'job/follow',
      { request: { sessionId, jobId, offset } },
      { timeoutMs: 2500, maxItems: 20 },
    );
    let output = '';
    let status = null;
    for (const f of items) {
      if (f?.type === 'opened' && f.job) {
        status = f.job;
      } else if (f?.type === 'chunk' && typeof f.data === 'string') {
        output += f.data;
      } else if ((f?.type === 'output' || f?.type === 'chunks') && Array.isArray(f.chunks)) {
        for (const c of f.chunks) output += typeof c === 'string' ? c : (c?.data || c?.text || '');
      } else if (f?.type === 'status' && f.job) {
        status = f.job;
      }
    }
    return { sessionId, jobId, status, output: output.slice(-8000) };
  }

  async getAuxiliaryModels() {
    const desc = await this.rpc('settings/describe', {});
    const namespaces = Array.isArray(desc?.namespaces) ? desc.namespaces : [];
    const aux = namespaces
      .filter((n) => n && typeof n.ns === 'string' && n.ns.startsWith('auxiliary-model'))
      .map((n) => ({
        namespace: n.ns,
        revision: n.revision ?? 0,
        value: n.value ?? {},
      }));
    return { supported: aux.length > 0, tasks: aux };
  }

  async addModelProvider({
    id,
    baseUrl,
    api = 'openai-completions',
    apiKeyEnvVar = null,
    model = null,
    name = null,
    displayName = null,
    contextWindow = null,
    maxTokens = null,
    vision = false,
    discoverOnly = false,
    force = false,
  }) {
    if (!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(id)) {
      throw new DshError('id 必须以小写字母开头，仅含小写字母、数字和中划线', 'dsh/invalid-arg');
    }
    const key = apiKeyEnvVar ? (process.env[apiKeyEnvVar] || '').trim() : '';

    let resolvedModel = model;
    if (discoverOnly || !resolvedModel) {
      const req = { baseURL: baseUrl, api };
      if (key) req.apiKey = key;
      let found = await this.rpc('llm/discoverModels', { settingsNs: 'llm-pi-ai', request: req });
      if (found && !Array.isArray(found)) found = found.models || [];
      found = (found || []).filter((r) => r && typeof r === 'object');
      if (discoverOnly) {
        return { discovered: found.map((r) => ({ id: r.id, name: r.name || '' })) };
      }
      if (found.length === 1) {
        resolvedModel = found[0].id;
      } else if (found.length === 0) {
        throw new DshError('接口未返回模型列表，请显式指定 model', 'dsh/no-models');
      } else {
        throw new DshError(
          `接口返回多个模型，请显式指定 model：${found.slice(0, 20).map((r) => r.id).join(', ')}`,
          'dsh/multiple-models',
        );
      }
    }

    const desc = await this.rpc('settings/describe', {});
    const view = (desc?.namespaces || []).find((n) => n?.ns === 'llm-pi-ai');
    if (!view) {
      throw new DshError('Host 未暴露 llm-pi-ai 设置分节', 'dsh/missing-namespace');
    }
    const existing = view.value?.providers || {};
    if (existing[id] && !force) {
      throw new DshError(`提供方 ${id} 已存在，请传 force=true 覆盖或更换 id`, 'dsh/exists');
    }

    const entry = { id: resolvedModel };
    if (name) entry.name = name;
    if (contextWindow) entry.contextWindow = contextWindow;
    if (maxTokens) entry.maxTokens = maxTokens;
    if (vision) entry.input = ['text', 'image'];

    const keyRef = id.toUpperCase().replace(/[^A-Z0-9]+/g, '_') + '_API_KEY';
    const profile = {
      displayName: displayName || id,
      api,
      baseURL: baseUrl,
      models: [entry],
    };
    if (key) profile.apiKeyEnv = keyRef;
    if (vision) profile.defaultInput = ['text', 'image'];

    await this.rpc('settings/mutate', {
      ns: 'llm-pi-ai',
      ops: [{ op: 'set', path: ['providers', id], value: profile }],
      expectedRevision: view.revision ?? 0,
    });
    if (key) {
      await this.rpc('credentials/set', { ref: keyRef, value: key });
    }
    this._staticCache.fetchedAt = 0;
    return { configured: true, provider: id, model: resolvedModel, vision, keyStored: Boolean(key) };
  }

  /**
   * High-efficiency 1-step task runner: resolve/create session -> apply preset/model/permission ->
   * prompt -> native session/wait -> compact turn summary (collapses 4-6 MCP tool calls into 1).
   */
  async runTask({
    prompt,
    sessionId = null,
    cwd = null,
    workspaceId = null,
    reuseLatest = false,
    preset = null,
    provider = null,
    model = null,
    reasoningEffort = null,
    permissionPreset = null,
    confirmDangerFullAccess = false,
    mode = 'queue',
    imagePaths = [],
    waitSeconds = 90,
    includeThinking = false,
  }) {
    if (!prompt || !prompt.trim()) {
      throw new DshError('prompt 不能为空', 'dsh/empty-prompt');
    }
    if (prompt.trim().startsWith('/')) {
      throw new DshError(
        '以 "/" 开头的是 slash 命令，请改用 dsh_slash_command，不要通过 dsh_run_task 发送。',
        'dsh/slash-not-allowed',
      );
    }
    if (permissionPreset === 'danger-full-access' && !confirmDangerFullAccess) {
      throw new DshError(
        '切到 danger-full-access 需要用户明确授权并传 confirmDangerFullAccess=true。',
        'dsh/danger-confirmation-required',
      );
    }

    await this.ensureWorkspacesLoaded(1500);

    // 1. Resolve target session (explicit sessionId > optional reuseLatest in workspace/cwd > create new)
    let targetSessionId = sessionId;
    let sessionOrigin = 'existing';
    let resolvedWorkspace = null;

    if (!targetSessionId && reuseLatest) {
      let targetWsId = workspaceId;
      let targetCwdCanon = null;
      if (!targetWsId && cwd) {
        const matched = this.matchWorkspaceForPath(cwd);
        if (matched) targetWsId = matched.workspaceId;
        targetCwdCanon = canonicalLocalPath(cwd);
      }
      const listed = await this.listSessions({
        workspaceId: targetWsId || null,
        includeArchived: false,
        limit: 50,
      });
      const candidate = listed.items.find((s) => {
        if (s.running) return false;
        if (targetWsId) return s.workspaceId === targetWsId;
        if (targetCwdCanon && s.cwd) return canonicalLocalPath(s.cwd) === targetCwdCanon;
        return !cwd;
      });
      if (candidate) {
        targetSessionId = candidate.sessionId;
        sessionOrigin = 'reused';
        resolvedWorkspace = candidate.workspaceId
          ? { workspaceId: candidate.workspaceId, title: candidate.workspaceTitle }
          : null;
      }
    }

    if (!targetSessionId) {
      const created = await this.createSession({
        cwd: cwd || null,
        workspaceId: workspaceId || null,
        preset: preset || 'standard',
      });
      targetSessionId = created.sessionId;
      sessionOrigin = 'created';
      resolvedWorkspace = created.workspaceId
        ? { workspaceId: created.workspaceId, title: created.workspaceTitle }
        : null;
    }

    // 2. Apply optional mode / model+effort / permission overrides in parallel where safe
    const configOps = [];
    if (preset && sessionOrigin !== 'created') {
      configOps.push(
        this.rpc('agentPresets/select', { agentId: targetSessionId, agentPreset: preset }),
      );
    }
    if (model || provider || reasoningEffort) {
      let targetProv = provider;
      let targetModel = model;
      if (!targetProv || !targetModel) {
        const sc = await this._getStaticCatalogs();
        const groups = sc?.catalog?.groups || [];
        if (targetModel && !targetProv) {
          const q = targetModel.toLowerCase();
          for (const g of groups) {
            const found = (g.models || []).find((m) => m.id.toLowerCase() === q || (m.name || '').toLowerCase() === q);
            if (found) {
              targetProv = g.id;
              targetModel = found.id;
              break;
            }
          }
        }
        if (!targetProv || !targetModel) {
          const def = sc?.catalog?.default;
          if (def?.provider && def?.model) {
            targetProv = targetProv || def.provider;
            targetModel = targetModel || def.model;
          }
        }
      }
      if (!targetProv || !targetModel) {
        throw new DshError(`无法解析模型 ${provider || ''}/${model || ''}，请先用 dsh_catalog(kind="models") 查看可用模型。`, 'dsh/model-not-found');
      }
      const req = { sessionId: targetSessionId, provider: targetProv, model: targetModel };
      if (reasoningEffort) req.reasoningEffort = reasoningEffort;
      configOps.push(
        this.rpc('session/selectModel', { request: req }),
      );
    }
    if (permissionPreset) {
      configOps.push(
        this.rpc('commands/execute', {
          agentId: targetSessionId,
          line: `/permission ${permissionPreset}`,
          submittedAttachments: [],
        }),
      );
    }
    if (configOps.length > 0) {
      await Promise.all(configOps);
    }

    // 3. Snapshot cursor before sending prompt (only when waiting)
    let beforeSeq = null;
    if (waitSeconds > 0) {
      const st = await this.rpc('session/state', { request: { sessionId: targetSessionId } }).catch(() => null);
      if (typeof st?.cursor === 'number') beforeSeq = st.cursor;
    }

    // 4. Send prompt
    await this.sendPrompt({
      sessionId: targetSessionId,
      text: prompt,
      mode,
      imagePaths,
    });

    if (!waitSeconds || waitSeconds <= 0) {
      return {
        sessionId: targetSessionId,
        sessionOrigin,
        workspace: resolvedWorkspace,
        status: 'dispatched',
        waited: false,
      };
    }

    // 5. Wait via native server-side session/wait
    const waitRes = await this.waitSession({
      sessionId: targetSessionId,
      timeoutSeconds: waitSeconds,
      afterSeq: beforeSeq,
      maxMessages: 40,
    });

    // 6. Gather concise turn summary (assistant final text + tool calls executed)
    let finalReply = '';
    const toolsUsed = [];
    let turnEntries = waitRes.messages || [];
    if (beforeSeq !== null) {
      try {
        const hist = await this.fetchHistory({
          sessionId: targetSessionId,
          sinceSeq: beforeSeq,
          limit: 80,
          includeThinking,
          includeToolResults: false,
        });
        if (hist?.entries?.length) turnEntries = hist.entries;
      } catch {
        // keep waitRes.messages
      }
    }
    for (const entry of turnEntries) {
      if (entry.role === 'assistant' && entry.text) {
        finalReply = entry.text;
      } else if (entry.role === 'tool_call') {
        toolsUsed.push({
          tool: entry.toolName,
          argsPreview: (entry.argumentsPreview || '').slice(0, 140),
        });
      }
    }

    return {
      sessionId: targetSessionId,
      sessionOrigin,
      workspace: resolvedWorkspace,
      status: waitRes.reason,
      running: waitRes.running,
      cursor: waitRes.cursor,
      finalReply,
      toolsUsedCount: toolsUsed.length,
      toolsUsed: toolsUsed.slice(-15),
      pendingApprovals: waitRes.pendingApprovals,
      pendingQuestions: waitRes.pendingQuestions,
      messages: turnEntries.slice(-20),
    };
  }
}
