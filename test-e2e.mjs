/**
 * End-to-end verification of the bundled ~/.gemini/config/plugins/dsh MCP Server & MCP App
 * against a realistic mock Typert HTTP + Multiplexed WebSocket DSH Host (0.4 & 0.3 modes).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = process.env.DSH_PLUGIN_ROOT || __dirname;
const SERVER_BIN = path.join(PLUGIN_ROOT, 'server', 'index.mjs');
const SECRET_TOKEN = 'super-secret-test-token-99887766';

function createMockDshHost({ versionMode = '0.4' } = {}) {
  let wsPeerCookie = null;
  let httpPeerCookie = null;
  let eventsClientId = 'client-mock-001';
  let activeWs = null;
  let activeEventsStreamId = null;
  let activeControlStreamId = null;
  let activeFollowStreamId = null;
  const receivedEventResults = [];
  const receivedRpcCalls = [];

  const mainDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ws-main-'));
  const extraDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ws-extra-'));

  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');

    if (req.method === 'GET' && u.pathname === '/connect') {
      const token = u.searchParams.get('token');
      const interactions = u.searchParams.get('interactions') || 'none';
      if (token !== SECRET_TOKEN) {
        res.writeHead(401);
        res.end('invalid token');
        return;
      }
      const cookie = `dsh-api=${interactions}-${Math.random().toString(36).slice(2)}`;
      if (interactions === 'answer') wsPeerCookie = cookie;
      else httpPeerCookie = cookie;
      res.writeHead(302, { 'Set-Cookie': `${cookie}; HttpOnly; Path=/`, Location: '/' });
      res.end();
      return;
    }

    if (req.method === 'POST' && u.pathname.startsWith('/api/')) {
      const method = u.pathname.slice('/api/'.length);
      const cookie = req.headers.cookie || '';
      if (cookie !== httpPeerCookie && cookie !== wsPeerCookie) {
        res.writeHead(401);
        res.end('unauthorized');
        return;
      }
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf-8'));
        const args = body?.payload?.args || {};
        receivedRpcCalls.push({ method, args, cookie });

        const reply = (value) => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ type: 'server-response', rpcId: body.rpcId, result: { ok: true, value } }));
        };
        const fail = (code, message) => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ type: 'server-response', rpcId: body.rpcId, result: { ok: false, error: { code, message } } }));
        };

        if (method === '$events/result') {
          if (cookie !== wsPeerCookie) return fail('gateway/interactions-forbidden', 'wrong peer cookie');
          receivedEventResults.push(args);
          if (activeWs && activeEventsStreamId) {
            activeWs.send(JSON.stringify({
              type: 'item',
              streamId: activeEventsStreamId,
              value: { type: 'cancel', eventId: args.eventId },
            }));
          }
          return reply(undefined);
        }
        if (method === 'session/list') {
          return reply({
            items: [
              {
                sessionId: 'sess-alpha-001',
                running: false,
                blank: false,
                agentPreset: 'standard',
                cwd: mainDir,
                updatedAt: Date.now(),
                projections: { values: { title: 'Refactor Auth' } },
              },
            ],
          });
        }
        if (method === 'models/catalog') {
          return reply({
            default: { provider: 'deepseek-account', model: 'deepseek-v4', reasoningEffort: 'high' },
            routableProviders: ['deepseek-account'],
            groups: [{ id: 'deepseek-account', name: 'DeepSeek', models: [{ id: 'deepseek-v4', name: 'DeepSeek V4' }] }],
          });
        }
        if (method === 'agentPresets/list') {
          return reply({ presets: [{ id: 'standard', name: 'Standard', isDefault: true }, { id: 'ptc', name: 'PTC' }] });
        }
        if (method === 'permissionPresets/catalog') {
          return reply({ defaultPreset: 'workspace-write' });
        }
        if (method === 'session/create') {
          return reply({ sessionId: 'sess-new-002', agentPreset: args.request?.agentPreset || 'standard' });
        }
        if (method === 'session/state') {
          return reply({ cursor: 5, active: true, running: false, queue: [], pendingInput: [] });
        }
        if (method === 'session/prompt') {
          return reply({ accepted: true });
        }
        if (method === 'session/selectModel') {
          const r = args.request || {};
          if (!r.sessionId || !r.provider || !r.model) return fail('gateway/arguments-invalid', 'missing sessionId/provider/model');
          return reply({ selection: { provider: r.provider, model: r.model, reasoningEffort: r.reasoningEffort } });
        }
        if (method === 'agentPresets/select') {
          return reply({ preset: args.agentPreset || 'standard' });
        }
        if (method === 'session/wait') {
          return reply({
            reason: 'input-required',
            state: { cursor: 7, active: true, running: true, queue: [], pendingInput: ['approval', 'question'] },
            output: {
              truncated: false,
              records: [
                {
                  type: 'event',
                  event: {
                    seq: 7,
                    type: 'assistant/message',
                    data: { message: { content: [{ type: 'text', text: '准备执行测试，请批准或确认方案。' }] } },
                  },
                },
              ],
            },
          });
        }
        if (method === 'session/events') {
          return reply({
            cursor: 7,
            hasMore: false,
            records: [
              { type: 'event', event: { seq: 6, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '跑一下测试' }] } } },
              { type: 'event', event: { seq: 7, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '准备执行测试，请批准或确认方案。' }] } } } },
            ],
          });
        }
        if (method === 'session/projections') {
          return reply({ values: { userQuestions: { active: [] } } });
        }
        if (method === 'session/search') {
          return reply({
            hasMore: false,
            items: [{ sessionId: 'sess-alpha-001', snippet: 'legacy v0.3 unary search hit' }],
          });
        }
        if (method === 'commands/execute') {
          return reply({ result: { kind: 'ok', text: `Executed ${args.line}` } });
        }
        if (method === 'settings/describe') {
          return reply({
            namespaces: [
              { ns: 'auxiliary-model-session-title', revision: 1, value: { model: 'primary' } },
              { ns: 'llm-pi-ai', revision: 2, value: { providers: {} } },
            ],
          });
        }
        res.writeHead(404);
        res.end('unknown method');
      });
      return;
    }

    res.writeHead(404);
    res.end('not found');
  });

  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    if (req.url !== '/api/remote.mux' || req.headers.cookie !== wsPeerCookie) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      activeWs = ws;
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf-8'));
        if (msg.type !== 'open') return;
        const { streamId, endpoint } = msg;

        if (endpoint === '$events') {
          activeEventsStreamId = streamId;
          ws.send(JSON.stringify({
            type: 'item',
            streamId,
            value: { type: 'ready', clientId: eventsClientId, host: { home: os.homedir() } },
          }));
          // Immediately push one live approval and one live plan-review question!
          ws.send(JSON.stringify({
            type: 'item',
            streamId,
            value: {
              type: 'waterfall',
              event: 'approval/request',
              eventId: 'ev-approve-1',
              agentId: 'sess-alpha-001',
              request: { toolName: 'pwsh', callId: 'call-pwsh-1', reason: 'Run npm test' },
            },
          }));
          ws.send(JSON.stringify({
            type: 'item',
            streamId,
            value: {
              type: 'waterfall',
              event: 'user-questions/request',
              eventId: 'ev-question-1',
              agentId: 'sess-alpha-001',
              request: {
                callId: 'call-plan-1',
                questions: [
                  {
                    id: 'plan',
                    question: '是否批准这个重构方案？',
                    detail: '## 重构计划\n1. 抽离 AuthClient\n2. 补单测',
                    options: [{ label: '批准执行' }, { label: '需要修改' }],
                    intent: { kind: 'plan-review', approve: '批准执行' },
                  },
                ],
              },
            },
          }));
          return;
        }

        if (endpoint === 'workspace/follow') {
          const baseline = {
            items: [
              {
                workspaceId: 'ws-001',
                title: 'Demo MultiRoot',
                path: mainDir,
                ...(versionMode === '0.4' ? { defaultEnvironmentId: 'env-001' } : {}),
                sessionIds: ['sess-alpha-001'],
              },
            ],
            archivedSessionIds: [],
            pinnedSessionIds: ['sess-alpha-001'],
          };
          if (versionMode === '0.4') {
            baseline.environments = [
              {
                environmentId: 'env-001',
                resources: [{ kind: 'dir', path: mainDir }, { kind: 'dir', path: extraDir }],
              },
            ];
          }
          ws.send(JSON.stringify({ type: 'item', streamId, value: { type: 'baseline', value: baseline } }));
          return;
        }

        if (endpoint === 'session/searchStream') {
          if (versionMode === '0.3') {
            ws.send(JSON.stringify({
              type: 'error',
              streamId,
              error: { code: 'gateway/unknown-endpoint', message: 'not found' },
            }));
            return;
          }
          ws.send(JSON.stringify({
            type: 'item',
            streamId,
            value: { type: 'matches', items: [{ sessionId: 'sess-alpha-001', snippet: 'v0.4 full-text hit' }] },
          }));
          ws.send(JSON.stringify({
            type: 'item',
            streamId,
            value: { type: 'done', hasMore: false, available: true, complete: true },
          }));
          ws.send(JSON.stringify({ type: 'end', streamId }));
          return;
        }

        if (endpoint === 'session/control') {
          if (versionMode === '0.3') {
            ws.send(JSON.stringify({
              type: 'error',
              streamId,
              error: { code: 'gateway/unknown-endpoint', message: 'not found' },
            }));
            return;
          }
          activeControlStreamId = streamId;
          ws.send(JSON.stringify({
            type: 'item',
            streamId,
            value: {
              type: 'baseline',
              value: {
                projections: {
                  'sess-alpha-001': { asOfSeq: 7, values: { title: 'Refactor Auth' } },
                },
              },
            },
          }));
          return;
        }

        if (endpoint === 'session/follow') {
          if (versionMode === '0.3') {
            ws.send(JSON.stringify({
              type: 'error',
              streamId,
              error: { code: 'gateway/unknown-endpoint', message: 'not found' },
            }));
            return;
          }
          activeFollowStreamId = streamId;
          ws.send(JSON.stringify({
            type: 'item',
            streamId,
            value: {
              type: 'snapshot',
              cursor: 7,
              hasMore: false,
              projections: { asOfSeq: 7, values: { title: 'Refactor Auth', userQuestions: { active: [] } } },
              assistantStream: { revision: 0 },
              records: [
                { type: 'event', event: { seq: 6, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '跑一下测试' }] } } },
                { type: 'event', event: { seq: 7, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '准备执行测试，请批准或确认方案。' }] } } } },
              ],
            },
          }));
          return;
        }

        if (endpoint === 'job/list') {
          ws.send(JSON.stringify({
            type: 'item',
            streamId,
            value: { type: 'baseline', jobs: [{ jobId: 'job-1', command: 'npm run dev', status: 'running' }] },
          }));
          return;
        }
      });
    });
  });

  return {
    server,
    mainDir,
    extraDir,
    receivedEventResults,
    receivedRpcCalls,
    pushControlTitle(sessionId, title) {
      if (activeWs && activeControlStreamId) {
        activeWs.send(JSON.stringify({
          type: 'item',
          streamId: activeControlStreamId,
          value: { type: 'projection', sessionId, seq: 9, changes: { title } },
        }));
      }
    },
    pushFollowChunk(text) {
      if (activeWs && activeFollowStreamId) {
        activeWs.send(JSON.stringify({
          type: 'item',
          streamId: activeFollowStreamId,
          value: {
            type: 'assistant-stream',
            frame: { type: 'chunk', attemptId: 'att-1', index: 0, revision: 1, chunk: { type: 'text-delta', index: 0, text } },
          },
        }));
      }
    },
    async start() {
      await new Promise((r) => server.listen(0, '127.0.0.1', r));
      const { port } = server.address();
      return `http://127.0.0.1:${port}`;
    },
    async close() {
      for (const client of wss.clients) client.terminate();
      await new Promise((r) => server.close(r));
      fs.rmSync(mainDir, { recursive: true, force: true });
      fs.rmSync(extraDir, { recursive: true, force: true });
    },
  };
}

async function testBundledBridgePlugin() {
  const bridgeMod = await import('./bridge/index.js');
  assert.equal(bridgeMod.name, 'maoqiyu-bridge');
  assert.deepEqual(bridgeMod.inject, ['webServer', 'webApp']);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'maoqiyu-bridge-test-'));
  const bridgeHostFile = path.join(tmpDir, 'host.json');
  const prevEnv = process.env.MAOQIYU_HOST_FILE;
  process.env.MAOQIYU_HOST_FILE = bridgeHostFile;

  try {
    let cleanupFn = null;
    const mockCtx = {
      webServer: {},
      webApp: { getAdvertisedUrl: () => 'http://127.0.0.1:9463/' },
      emit(_target, event, _advertised, entries) {
        if (event === 'webserver/entry-url') {
          entries.push({ url: `http://127.0.0.1:9463/?token=${SECRET_TOKEN}` });
        }
      },
      effect(fn) {
        cleanupFn = fn();
      },
    };
    bridgeMod.apply(mockCtx);
    assert.ok(fs.existsSync(bridgeHostFile), 'maoqiyu-bridge must write host.json');
    const written = JSON.parse(fs.readFileSync(bridgeHostFile, 'utf-8'));
    assert.equal(written.url, `http://127.0.0.1:9463/?token=${SECRET_TOKEN}`);
    assert.equal(written.pid, process.pid);
    assert.equal(written.bridge, 'maoqiyu-bridge');

    // Dispose cleans up host.json when owned by same PID
    cleanupFn();
    assert.equal(fs.existsSync(bridgeHostFile), false, 'maoqiyu-bridge must unlink host.json on unload');

    // Dispose must NOT unlink host.json if replaced by a newer PID
    bridgeMod.apply(mockCtx);
    fs.writeFileSync(bridgeHostFile, JSON.stringify({ url: written.url, pid: process.pid + 999 }));
    cleanupFn();
    assert.equal(fs.existsSync(bridgeHostFile), true, 'maoqiyu-bridge must keep host.json owned by another PID');
    console.log('[PASS] Bundled maoqiyu-bridge plugin (atomic write + PID-safe unload cleanup)');
  } finally {
    if (prevEnv === undefined) delete process.env.MAOQIYU_HOST_FILE;
    else process.env.MAOQIYU_HOST_FILE = prevEnv;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function runTests() {
  await testBundledBridgePlugin();

  const tmpMaoqiyuHome = fs.mkdtempSync(path.join(os.tmpdir(), 'maoqiyu-home-test-'));
  const tmpDshctlHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dshctl-home-test-'));
  const tmpHostFile = path.join(tmpMaoqiyuHome, 'host.json');
  const tmpLegacyHostFile = path.join(tmpDshctlHome, 'host.json');
  // Start with offline dead port in ~/.maoqiyu/host.json to test offline resilience first
  fs.writeFileSync(tmpHostFile, JSON.stringify({ url: `http://127.0.0.1:1/?token=${SECRET_TOKEN}`, bridge: 'maoqiyu-bridge' }));

  const transport = new StdioClientTransport({
    command: 'node',
    args: [SERVER_BIN],
    env: {
      ...process.env,
      MAOQIYU_HOST_FILE: '',
      DSHCTL_HOST_FILE: '',
      MAOQIYU_HOME: tmpMaoqiyuHome,
      DSHCTL_HOME: tmpDshctlHome,
      DSH_URL: '',
      DSH_TOKEN: '',
    },
  });
  const client = new Client({ name: 'e2e-harness', version: '1.0.0' }, {});
  await client.connect(transport);

  try {
    // 1. Tool listing & metadata validation
    const { tools } = await client.listTools();
    const byName = new Map(tools.map((t) => [t.name, t]));
    console.log(`Discovered ${tools.length} tools.`);

    const consoleTool = byName.get('dsh_open_console');
    assert.ok(consoleTool, 'dsh_open_console must exist');
    assert.equal(consoleTool._meta?.ui?.resourceUri, 'ui://dsh/console.html');
    const eps = consoleTool._meta?.['com.google.antigravity/ui']?.entrypoints || [];
    assert.equal(eps.length, 2, 'must expose aux_pane and global entrypoints');
    assert.equal(eps[0].hideFloatingComposer, true);

    for (const ro of ['dsh_status', 'dsh_sessions', 'dsh_log', 'dsh_search', 'dsh_pending_interactions', 'dsh_workspaces', 'dsh_catalog', 'dsh_jobs', 'dsh_wait']) {
      const t = byName.get(ro);
      assert.ok(t, `tool ${ro} missing`);
      assert.equal(t.annotations?.readOnlyHint, true, `${ro} must have readOnlyHint=true`);
      assert.equal(t.annotations?.destructiveHint, false, `${ro} must have destructiveHint=false`);
    }

    for (const appOnly of ['app_snapshot', 'app_session_detail', 'app_wait_update', 'app_decide_approval', 'app_answer_question', 'app_quick_send', 'app_quick_create', 'app_quick_control']) {
      const t = byName.get(appOnly);
      assert.ok(t, `app tool ${appOnly} missing`);
      assert.deepEqual(t._meta?.ui?.visibility, ['app'], `${appOnly} must be app-only`);
    }
    assert.ok(byName.get('dsh_run_task'), 'dsh_run_task must exist');
    console.log('[PASS] Tool metadata, AGY readOnly annotations, app-only visibility & dsh_run_task');

    // 2. MCP App HTML resource validation
    const res = await client.readResource({ uri: 'ui://dsh/console.html' });
    const content = res.contents[0];
    assert.equal(content.mimeType, 'text/html;profile=mcp-app');
    assert.ok(content.text.length > 5000 && content.text.length < 1024 * 1024);
    assert.ok(!/https?:\/\/(cdn|unpkg|cdnjs|fonts\.googleapis)/i.test(content.text), 'must be offline with zero CDNs');
    const scriptCloseCount = (content.text.match(/<\/script>/gi) || []).length;
    assert.equal(scriptCloseCount, 1, 'must have exactly one closing </script> tag');
    console.log(`[PASS] MCP App HTML resource (${(content.text.length / 1024).toFixed(1)} KiB, offline, valid)`);

    // 3. Offline resilience check (must NOT crash and must NOT leak SECRET_TOKEN!)
    const offlineStatus = await client.callTool({ name: 'dsh_status', arguments: {} });
    assert.equal(offlineStatus.structuredContent.online, false);
    assert.ok(!JSON.stringify(offlineStatus).includes(SECRET_TOKEN), 'token leaked in offline response!');
    console.log('[PASS] Offline resilience + zero token leak');

    // 4. Start Mock DSH v0.4 Host and hot-update host.json!
    const mock04 = createMockDshHost({ versionMode: '0.4' });
    const url04 = await mock04.start();
    try {
      await new Promise((r) => setTimeout(r, 40));
      fs.writeFileSync(tmpHostFile, JSON.stringify({ url: `${url04}?token=${SECRET_TOKEN}`, pid: process.pid }));

      const st = await client.callTool({ name: 'dsh_status', arguments: {} });
      assert.equal(st.structuredContent.online, true);
      assert.equal(st.structuredContent.capabilities.detectedGeneration, '0.4.x');
      assert.equal(st.structuredContent.capabilities.multiRootWorkspace, true);
      assert.equal(st.structuredContent.counts.pendingApprovals, 1);
      assert.equal(st.structuredContent.counts.pendingQuestions, 1);
      assert.ok(!JSON.stringify(st).includes(SECRET_TOKEN), 'token leaked in status!');
      console.log('[PASS] Hot host.json reload + DSH 0.4 status & live $events');

      // Multi-root workspace auto-matching on SECONDARY directory!
      const created = await client.callTool({
        name: 'dsh_create_session',
        arguments: { cwd: mock04.extraDir, preset: 'standard' },
      });
      assert.equal(created.structuredContent.created.workspaceId, 'ws-001', 'must match multi-root secondary dir!');
      console.log('[PASS] DSH 0.4 multi-root workspace matching');

      // Safety guardrails: dsh_send blocks /slash, dsh_slash_command blocks danger-full-access, dsh_respond blocks userConfirmed=false
      const badSend = await client.callTool({ name: 'dsh_send', arguments: { sessionId: 'sess-alpha-001', text: '/plan' } });
      assert.equal(badSend.isError, true);
      const badDanger = await client.callTool({ name: 'dsh_slash_command', arguments: { sessionId: 'sess-alpha-001', command: '/permission danger-full-access' } });
      assert.equal(badDanger.isError, true);
      const badConsent = await client.callTool({
        name: 'dsh_respond_interaction',
        arguments: { kind: 'approval', sessionId: 'sess-alpha-001', eventId: 'ev-approve-1', decision: 'allowed-once', userConfirmed: false },
      });
      assert.equal(badConsent.isError, true);
      console.log('[PASS] Safety guardrails (/slash, danger-full-access, consent gate)');

      // Native session/wait returns assistant message + live pending approvals & questions
      const waited = await client.callTool({ name: 'dsh_wait', arguments: { sessionId: 'sess-alpha-001', timeoutSeconds: 5 } });
      assert.equal(waited.structuredContent.reason, 'input-required');
      assert.equal(waited.structuredContent.pendingApprovals.length, 1);
      assert.equal(waited.structuredContent.pendingQuestions.length, 1);
      console.log('[PASS] Native session/wait + pending interactions enrichment');

      // App-only human approval & plan-review answer via $events/result
      const appAppr = await client.callTool({
        name: 'app_decide_approval',
        arguments: { sessionId: 'sess-alpha-001', eventId: 'ev-approve-1', decision: 'allowed-once' },
      });
      assert.equal(appAppr.structuredContent.ok, true);
      const appAns = await client.callTool({
        name: 'app_answer_question',
        arguments: { sessionId: 'sess-alpha-001', eventId: 'ev-question-1', answers: [{ id: 'plan', selected: ['批准执行'] }] },
      });
      assert.equal(appAns.structuredContent.ok, true);
      assert.equal(mock04.receivedEventResults.length, 2);
      assert.equal(mock04.receivedEventResults[0].outcome.value, 'allowed-once');
      assert.deepEqual(mock04.receivedEventResults[1].outcome.value, { answers: [{ id: 'plan', selected: ['批准执行'] }] });
      console.log('[PASS] App-only approval & plan-review question answer via $events/result');

      // DSH 0.4 streaming full-text search + jobs + auxiliary models
      const s04 = await client.callTool({ name: 'dsh_search', arguments: { query: 'auth', archived: 'include' } });
      assert.equal(s04.structuredContent.protocol, 'v0.4-stream');
      assert.equal(s04.structuredContent.items[0].snippet, 'v0.4 full-text hit');
      const jobs = await client.callTool({ name: 'dsh_jobs', arguments: { sessionId: 'sess-alpha-001' } });
      assert.equal(jobs.structuredContent.jobs[0].jobId, 'job-1');
      const aux = await client.callTool({ name: 'dsh_catalog', arguments: { kind: 'auxiliary_models' } });
      assert.equal(aux.structuredContent.supported, true);
      console.log('[PASS] DSH 0.4 searchStream, jobs, and auxiliary_models');

      // Zero-HTTP-RPC session/follow cache + Keep-Alive & cached steady-state snapshot
      const detail1 = await client.callTool({
        name: 'app_session_detail',
        arguments: { sessionId: 'sess-alpha-001', limit: 50 },
      });
      assert.equal(detail1.structuredContent.history.source, 'ws-follow', 'detail must be served from live WS session/follow');
      const snap1 = await client.callTool({ name: 'app_snapshot', arguments: {} });
      const rpcCountBefore = mock04.receivedRpcCalls.length;
      const t0 = Date.now();
      const [snap2, detail2] = await Promise.all([
        client.callTool({ name: 'app_snapshot', arguments: {} }),
        client.callTool({ name: 'app_session_detail', arguments: { sessionId: 'sess-alpha-001', limit: 50 } }),
      ]);
      const elapsedMs = Date.now() - t0;
      const rpcDelta = mock04.receivedRpcCalls.length - rpcCountBefore;
      assert.equal(rpcDelta, 0, `expected 0 HTTP RPCs on cached snapshot+detail, got ${rpcDelta}`);
      assert.ok(elapsedMs < 150, `expected <150ms cached refresh, got ${elapsedMs}ms`);
      console.log(`[PASS] Zero-HTTP-RPC WS follow + cached snapshot (rpcDelta=${rpcDelta}, ${elapsedMs}ms)`);

      // Event-driven app_wait_update wakes immediately on live session/follow assistant-stream chunk!
      const ver = Math.max(snap2.structuredContent.version || 0, detail2.structuredContent.version || 0);
      const waitT0 = Date.now();
      const waitPromise = client.callTool({
        name: 'app_wait_update',
        arguments: { sinceVersion: ver, sessionId: 'sess-alpha-001', timeoutMs: 5000 },
      });
      setTimeout(() => mock04.pushFollowChunk('正在实时流式输出中…'), 60);
      const wakeRes = await waitPromise;
      const wakeMs = Date.now() - waitT0;
      assert.equal(wakeRes.structuredContent.changed, true);
      assert.equal(wakeRes.structuredContent.detail?.liveAssistant?.streaming, true);
      assert.equal(wakeRes.structuredContent.detail?.liveAssistant?.text, '正在实时流式输出中…');
      assert.ok(wakeMs < 1000, `expected fast WS wake, got ${wakeMs}ms`);
      console.log(`[PASS] Event-driven app_wait_update woke on live streaming token in ${wakeMs}ms`);

      // session/control live projection update wakes app_wait_update with updated title!
      const ver2 = wakeRes.structuredContent.version;
      const ctrlPromise = client.callTool({
        name: 'app_wait_update',
        arguments: { sinceVersion: ver2, sessionId: 'sess-alpha-001', timeoutMs: 5000 },
      });
      setTimeout(() => mock04.pushControlTitle('sess-alpha-001', 'Live Renamed Title'), 50);
      const ctrlWake = await ctrlPromise;
      assert.equal(ctrlWake.structuredContent.changed, true);
      const updatedSess = ctrlWake.structuredContent.snapshot?.sessions?.find((s) => s.sessionId === 'sess-alpha-001');
      assert.equal(updatedSess?.title, 'Live Renamed Title');
      console.log('[PASS] session/control live projection woke app_wait_update with live title');

      // 1-step dsh_run_task guardrails + end-to-end execution
      const badTaskSlash = await client.callTool({ name: 'dsh_run_task', arguments: { prompt: '/plan' } });
      assert.equal(badTaskSlash.isError, true);
      const badTaskDanger = await client.callTool({
        name: 'dsh_run_task',
        arguments: { prompt: 'run tests', permissionPreset: 'danger-full-access' },
      });
      assert.equal(badTaskDanger.isError, true);

      const taskRes = await client.callTool({
        name: 'dsh_run_task',
        arguments: {
          prompt: '帮我跑一下单元测试',
          cwd: mock04.extraDir,
          preset: 'standard',
          model: 'deepseek-v4',
          reasoningEffort: 'max',
          waitSeconds: 5,
        },
      });
      assert.equal(taskRes.structuredContent.sessionOrigin, 'created');
      assert.equal(taskRes.structuredContent.workspace?.workspaceId, 'ws-001');
      assert.equal(taskRes.structuredContent.status, 'input-required');
      assert.ok(taskRes.structuredContent.finalReply.includes('准备执行测试'));
      assert.ok(mock04.receivedRpcCalls.some((c) => c.method === 'session/selectModel' && c.args.request?.provider === 'deepseek-account' && c.args.request?.model === 'deepseek-v4' && c.args.request?.reasoningEffort === 'max'));
      console.log('[PASS] 1-step dsh_run_task (guardrails + multi-root workspace + model/effort + session/wait)');
    } finally {
      await mock04.close();
    }

    // 5. Switch to Mock DSH v0.3 Host to verify automatic fallback to unary session/search!
    const mock03 = createMockDshHost({ versionMode: '0.3' });
    const url03 = await mock03.start();
    try {
      await new Promise((r) => setTimeout(r, 80));
      fs.writeFileSync(tmpHostFile, JSON.stringify({ url: `${url03}?token=${SECRET_TOKEN}`, pid: process.pid + 1 }));
      await client.callTool({ name: 'dsh_status', arguments: {} });
      const s03 = await client.callTool({ name: 'dsh_search', arguments: { query: 'legacy' } });
      assert.equal(s03.structuredContent.protocol, 'v0.3-unary');
      assert.equal(s03.structuredContent.items[0].snippet, 'legacy v0.3 unary search hit');
      console.log('[PASS] DSH 0.3 automatic fallback to unary session/search');
    } finally {
      await mock03.close();
    }

    // 6. Hot-upgrade back from 0.3 -> 0.4 via legacy ~/.dshctl/host.json (dual-bridge compatibility)!
    const mock04Again = createMockDshHost({ versionMode: '0.4' });
    const url04Again = await mock04Again.start();
    try {
      await new Promise((r) => setTimeout(r, 80));
      fs.writeFileSync(tmpLegacyHostFile, JSON.stringify({ url: `${url04Again}?token=${SECRET_TOKEN}`, pid: process.pid + 2 }));
      const stUp = await client.callTool({ name: 'dsh_status', arguments: {} });
      assert.equal(stUp.structuredContent.capabilities.detectedGeneration, '0.4.x');
      const s04Up = await client.callTool({ name: 'dsh_search', arguments: { query: 'upgraded' } });
      assert.equal(s04Up.structuredContent.protocol, 'v0.4-stream');
      console.log('[PASS] Live 0.3 -> 0.4 hot-upgrade + dual-bridge (~/.maoqiyu & ~/.dshctl) auto-switch');
    } finally {
      await mock04Again.close();
    }

    console.log('\nALL E2E TESTS PASSED!');
  } finally {
    await client.close();
    fs.rmSync(tmpMaoqiyuHome, { recursive: true, force: true });
    fs.rmSync(tmpDshctlHome, { recursive: true, force: true });
  }
}

runTests().catch((err) => {
  console.error('E2E FAILED:', err);
  process.exit(1);
});
