/**
 * DeepSeek Harness (DSH) MCP Server + MCP App Host for Antigravity.
 *
 * Features:
 * - Adaptive support for DSH 0.3.x & 0.4.x (session/wait, session/searchStream + fallback,
 *   multi-root workspaces, user-questions/request + userQuestions/answer, jobs, attachments,
 *   queue control, auxiliary models).
 * - Persistent multiplexed WebSocket (/api/remote.mux) with hot host.json reload.
 * - Read-only MCP tool annotations (readOnlyHint=true, destructiveHint=false) for AGY Auto mode.
 * - Interactive SEP-1865 MCP App (ui://dsh/console.html) with app-only human-in-the-loop tools.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  registerAppResource,
  registerAppTool,
  RESOURCE_MIME_TYPE,
} from '@modelcontextprotocol/ext-apps/server';
import { z } from 'zod';
import { DshError, DshHostClient } from './dsh-client.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const CONSOLE_URI = 'ui://dsh/console.html';
const DEFAULT_HTML_PATH = path.resolve(__dirname, '../ui/console.html');

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const WRITE_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
};

const DESTRUCTIVE_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: false,
};

const APP_ONLY_META = {
  ui: { visibility: ['app'] },
};

function okResult(summaryText, structured = undefined) {
  const res = {
    content: [{ type: 'text', text: summaryText }],
  };
  if (structured !== undefined) {
    res.structuredContent = structured;
  }
  return res;
}

function errorResult(err) {
  const code = err instanceof DshError ? err.code : 'dsh/internal';
  const msg = err instanceof Error ? err.message : String(err);
  return {
    isError: true,
    content: [{ type: 'text', text: `[${code}] ${msg}` }],
    structuredContent: { ok: false, error: { code, message: msg } },
  };
}

function loadConsoleHtml() {
  const htmlPath = process.env.DSH_CONSOLE_HTML || DEFAULT_HTML_PATH;
  try {
    return fs.readFileSync(htmlPath, 'utf-8');
  } catch (err) {
    return `<!doctype html><html><body style="font-family:sans-serif;padding:16px"><h3>DSH Console HTML missing</h3><pre>${String(err.message)}</pre></body></html>`;
  }
}

export function createDshMcpServer(client = new DshHostClient()) {
  const server = new McpServer(
    { name: 'dsh-control', version: '1.1.0' },
    { capabilities: { tools: {}, resources: {} } },
  );

  // ── 1. MCP App Resource (ui://dsh/console.html) ────────────────────────
  registerAppResource(
    server,
    '猫骑鱼 · DSH Console',
    CONSOLE_URI,
    {
      description: '猫骑鱼 (Cat Rides Fish) — Unofficial interactive console for DeepSeek Harness (DSH): session monitor, live streaming, approval/question cockpit, and Antigravity handoff.',
      mimeType: RESOURCE_MIME_TYPE,
      _meta: {
        ui: {
          prefersBorder: false,
        },
      },
    },
    async () => ({
      contents: [
        {
          uri: CONSOLE_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: loadConsoleHtml(),
          _meta: {
            ui: { prefersBorder: false },
          },
        },
      ],
    }),
  );

  async function buildSnapshot(focusSessionId = null, forceRefresh = false) {
    return client.getFastSnapshot(focusSessionId, { forceRefresh });
  }

  // ── 2. MCP App Entrypoint Tool ─────────────────────────────────────────
  registerAppTool(
    server,
    'dsh_open_console',
    {
      title: '猫骑鱼 · DSH',
      description:
        '打开或刷新 Antigravity 侧边栏中的「猫骑鱼（DSH Console）」实时控制台（MCP App）：查看工作区/会话状态、实时日志、人工一键处理待审批与待回答问题，并将 DSH 结论带入 AGY 对话。',
      inputSchema: {
        sessionId: z.string().optional().describe('可选：打开控制台后默认聚焦的会话 ID'),
      },
      annotations: READ_ONLY_ANNOTATIONS,
      _meta: {
        ui: { resourceUri: CONSOLE_URI },
        'com.google.antigravity/ui': {
          entrypoints: [
            { type: 'aux_pane', title: '猫骑鱼 · DSH', hideFloatingComposer: true },
            { type: 'global', title: '猫骑鱼 · DSH' },
          ],
        },
      },
    },
    async ({ sessionId } = {}) => {
      try {
        const snap = await buildSnapshot(sessionId || null);
        const s = snap.status;
        const summary = s.online
          ? `DSH Console 已就绪 (${s.baseUrl} | ${s.counts.sessions} 个会话, ${s.counts.running} 运行中, ${s.counts.pendingApprovals} 待审批, ${s.counts.pendingQuestions} 待回答)。`
          : `DSH Host 当前离线 (${s.baseUrl})：${s.error}`;
        return okResult(summary, snap);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  // ── 3. Read-Only Tools (Auto-Approved in AGY v2.43+ Auto mode) ─────────

  server.registerTool(
    'dsh_status',
    {
      title: 'DSH Host Status',
      description: '检查本机 DSH Host 在线状态、连接地址、检测到的 0.3/0.4 协议能力、默认模型/模式/权限以及活跃会话和待处理交互计数。',
      inputSchema: {},
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async () => {
      try {
        const status = await client.getStatus();
        const out = { ...status, transport: client.getStats() };
        return okResult(JSON.stringify(out, null, 2), out);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'dsh_sessions',
    {
      title: 'List DSH Sessions',
      description: '列出 DSH 会话（完整 sessionId、标题、运行状态、模式、模型、目录、所属工作区、待审批/待回答数）。',
      inputSchema: {
        workspaceId: z.string().optional().describe('仅筛选该工作区下的会话'),
        runningOnly: z.boolean().optional().default(false).describe('仅列出正在运行的会话'),
        includeArchived: z.boolean().optional().default(false).describe('是否包含已归档会话'),
        limit: z.number().int().min(1).max(200).optional().default(40).describe('最多返回条数'),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args) => {
      try {
        const res = await client.listSessions(args || {});
        return okResult(JSON.stringify(res, null, 2), res);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'dsh_log',
    {
      title: 'Read DSH Session Log',
      description: '读取指定 DSH 会话的结构化对话历史（支持增量 sinceSeq、限制最近条数、展开思考与工具结果）。',
      inputSchema: {
        sessionId: z.string().describe('完整 sessionId'),
        limit: z.number().int().min(1).max(300).optional().default(40).describe('返回最近 N 条记录'),
        sinceSeq: z.number().int().optional().default(-1).describe('仅返回 seq 大于此值的增量事件'),
        includeThinking: z.boolean().optional().default(false).describe('是否包含模型思考过程'),
        includeToolResults: z.boolean().optional().default(false).describe('是否包含非错误工具输出与注入消息'),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args) => {
      try {
        const res = await client.fetchHistory(args);
        return okResult(JSON.stringify(res, null, 2), res);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'dsh_search',
    {
      title: 'Search DSH Sessions',
      description: '全文搜索 DSH 会话内容（自动适配：DSH 0.4+ 走 session/searchStream 全文索引，涵盖标题/正文/思考/工具调用；0.3.x 自动回退至 session/search）。',
      inputSchema: {
        query: z.string().describe('搜索关键词'),
        archived: z.enum(['exclude', 'include', 'only']).optional().default('exclude').describe('归档会话过滤（DSH 0.4+ 生效）'),
        expanded: z.boolean().optional().default(false).describe('是否请求更大结果窗口（DSH 0.4+ 生效）'),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args) => {
      try {
        const res = await client.searchSessions(args);
        return okResult(JSON.stringify(res, null, 2), res);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'dsh_pending_interactions',
    {
      title: 'List Pending Approvals & Questions',
      description: '读取 DSH 实时待审批项（approval/request）以及待回答问题（user-questions/request，含普通提问、plan-review 计划评审与 CUA 授权）。',
      inputSchema: {
        sessionId: z.string().optional().describe('可选：仅查看指定会话的待处理交互'),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ sessionId } = {}) => {
      try {
        const res = await client.getPendingInteractions(sessionId || null);
        return okResult(JSON.stringify(res, null, 2), res);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'dsh_workspaces',
    {
      title: 'List DSH Workspaces',
      description: '列出 DSH 已注册的工作区、挂载目录列表（支持 DSH 0.4 多目录工作区 environments）及成员会话数。',
      inputSchema: {},
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async () => {
      try {
        await client.ensureWorkspacesLoaded(3000);
        const res = client.getWorkspaces();
        return okResult(JSON.stringify(res, null, 2), res);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'dsh_catalog',
    {
      title: 'Inspect DSH Catalog (Models/Modes/Plugins/Skills/Auxiliary)',
      description: '查询 DSH 目录信息：models（可用模型与推理档位）、providers（提供方）、modes（agent preset）、plugins（插件清单）、skills（某会话可用技能）、auxiliary_models（DSH 0.4 辅助模型配置）。',
      inputSchema: {
        kind: z.enum(['models', 'providers', 'modes', 'plugins', 'skills', 'auxiliary_models']).describe('要查询的目录类型'),
        sessionId: z.string().optional().describe('查询 skills 时必填；查询 models 时可选用于显示该会话当前模型'),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ kind, sessionId }) => {
      try {
        let data;
        if (kind === 'models') {
          const catalog = await client.rpc('models/catalog', {});
          let current = null;
          if (sessionId) {
            const list = await client.listSessions({ includeArchived: true, limit: 200 });
            const found = list.items.find((s) => s.sessionId === sessionId);
            current = found?.model || null;
          }
          data = { current, default: catalog?.default || null, groups: catalog?.groups || [], failures: catalog?.failures || [] };
        } else if (kind === 'providers') {
          const [providers, catalog] = await Promise.all([
            client.rpc('llm/listProviders', {}),
            client.rpc('models/catalog', {}).catch(() => ({})),
          ]);
          const routable = new Set(catalog?.routableProviders || []);
          data = {
            providers: (providers || []).map((p) => ({
              id: p.id,
              name: p.name || '',
              routable: routable.has(p.id),
            })),
          };
        } else if (kind === 'modes') {
          data = await client.rpc('agentPresets/list', {});
        } else if (kind === 'plugins') {
          data = { plugins: await client.rpc('pluginManager/listPlugins', {}) };
        } else if (kind === 'skills') {
          if (!sessionId) throw new DshError('查询 skills 必须提供 sessionId', 'dsh/invalid-arg');
          data = await client.rpc('skills/list', { request: { sessionId } });
        } else if (kind === 'auxiliary_models') {
          data = await client.getAuxiliaryModels();
        }
        return okResult(JSON.stringify(data, null, 2), data);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'dsh_jobs',
    {
      title: 'Inspect DSH Background Jobs',
      description: '查看指定 DSH 会话中的后台 shell 任务列表；提供 jobId 时同时抓取最近输出日志。',
      inputSchema: {
        sessionId: z.string().describe('完整 sessionId'),
        jobId: z.string().optional().describe('可选：同时读取该后台任务的输出日志'),
        offset: z.number().int().min(0).optional().default(0).describe('读取输出字节偏移'),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ sessionId, jobId, offset }) => {
      try {
        const res = jobId
          ? await client.tailJob(sessionId, jobId, offset)
          : await client.listJobs(sessionId);
        return okResult(JSON.stringify(res, null, 2), res);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  // ── 4. Session & Workspace Execution Tools ─────────────────────────────

  server.registerTool(
    'dsh_run_task',
    {
      title: 'Run Task in DSH (One-Step)',
      description:
        '【推荐优先使用】一步到位向 DSH 派发任务并等待结果：自动匹配工作区（支持 DSH 0.4 多目录工作区）或复用/新建会话 → 应用模式/模型/推理强度/权限 → 发送指令 → 使用原生 session/wait 等待完成 → 返回最终回复、工具调用摘要与待审批项。将原本 4~6 次工具调用合并为 1 次。',
      inputSchema: {
        prompt: z.string().describe('发送给 DSH 的任务指令（不能以 / 开头，slash 命令请用 dsh_slash_command）'),
        sessionId: z.string().optional().describe('可选：直接向已有完整 sessionId 续发任务'),
        cwd: z.string().optional().describe('可选：目标项目目录（若命中已注册工作区会自动归入该工作区）'),
        workspaceId: z.string().optional().describe('可选：直接指定已注册工作区 ID'),
        reuseLatest: z.boolean().optional().default(false)
          .describe('无 sessionId 时，是否优先复用该工作区/目录下最近一个空闲未归档会话（默认 false 建新会话）'),
        preset: z.string().optional().describe('可选：模式 ID（如 standard / creator / ptc / chat）'),
        provider: z.string().optional().describe('可选：模型提供方 ID（如 deepseek-account）；省略时可仅传 model 自动匹配'),
        model: z.string().optional().describe('可选：模型 ID 或名称（如 deepseek-v4 / deepseek-flash）'),
        reasoningEffort: z.string().optional().describe('可选：推理强度档位（如 off / low / high / max）'),
        permissionPreset: z.enum(['read-only', 'workspace-write', 'danger-full-access']).optional()
          .describe('可选：切换本次会话权限档位；danger-full-access 必须显式传 confirmDangerFullAccess=true'),
        confirmDangerFullAccess: z.boolean().optional().default(false)
          .describe('仅在用户明确授权无人值守完全访问时置为 true'),
        mode: z.enum(['queue', 'steer']).optional().default('queue')
          .describe('queue=排队执行，steer=转向当前正在运行的 turn'),
        imagePaths: z.array(z.string()).optional().describe('可选：附带本地图片绝对路径列表'),
        waitSeconds: z.number().int().min(0).max(300).optional().default(90)
          .describe('原生等待秒数（默认 90s；0 表示不阻塞立即返回 sessionId，适合超长任务）'),
        includeThinking: z.boolean().optional().default(false).describe('返回的消息记录中是否包含思考过程'),
      },
      annotations: WRITE_ANNOTATIONS,
    },
    async (args) => {
      try {
        const res = await client.runTask(args);
        return okResult(JSON.stringify(res, null, 2), res);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'dsh_create_session',
    {
      title: 'Create DSH Session',
      description:
        '新建 DSH 会话（支持自动匹配多目录工作区或显式 workspaceId，指定模式 standard/ptc/chat/minimal/cordis），可选直接发送首条指令并原生等待结果（session/wait）。',
      inputSchema: {
        cwd: z.string().optional().describe('目标工程目录（若命中已注册工作区的主/副目录则自动归组）'),
        workspaceId: z.string().optional().describe('直接指定已注册工作区 ID（与 cwd 二选一）'),
        preset: z.string().optional().describe('模式 ID：standard（默认）、ptc、chat、minimal、cordis'),
        initialPrompt: z.string().optional().describe('可选：建好后立即发送的首条任务指令'),
        imagePaths: z.array(z.string()).optional().describe('可选：随首条指令附带的本地图片路径'),
        waitSeconds: z.number().int().min(0).max(600).optional().default(0)
          .describe('发完首条指令后原生等待秒数；0 表示不阻塞立即返回（长任务推荐 0，短任务推荐 30–120）'),
      },
      annotations: WRITE_ANNOTATIONS,
    },
    async ({ cwd, workspaceId, preset, initialPrompt, imagePaths, waitSeconds }) => {
      try {
        const created = await client.createSession({ cwd, workspaceId, preset });
        let sent = null;
        let waited = null;

        if (initialPrompt || (imagePaths && imagePaths.length > 0)) {
          let seqBefore = -1;
          try {
            const st = await client.rpc('session/state', { request: { sessionId: created.sessionId } });
            seqBefore = typeof st?.cursor === 'number' ? st.cursor : -1;
          } catch {}
          sent = await client.sendPrompt({
            sessionId: created.sessionId,
            text: initialPrompt || '',
            mode: 'queue',
            imagePaths: imagePaths || [],
          });
          if (waitSeconds > 0) {
            waited = await client.waitSession({
              sessionId: created.sessionId,
              timeoutSeconds: waitSeconds,
              afterSeq: seqBefore,
            });
          }
        }

        const out = { created, sent, waited };
        return okResult(JSON.stringify(out, null, 2), out);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'dsh_send',
    {
      title: 'Send Prompt to DSH Session',
      description: '向已有 DSH 会话发送/追加指令（支持 queue 排队或 steer 转向当前 turn，支持附带本地图片，可选用原生 session/wait 等待本轮结束）。绝不要用此工具发送 /plan 等 slash 命令，请改用 dsh_slash_command。',
      inputSchema: {
        sessionId: z.string().describe('完整 sessionId'),
        text: z.string().optional().default('').describe('发送给 DSH 的指令文本'),
        mode: z.enum(['queue', 'steer']).optional().default('queue').describe('queue=排队执行，steer=转向当前正在运行的 turn'),
        imagePaths: z.array(z.string()).optional().describe('可选：附带的本地图片绝对路径列表（png/jpg/webp/gif）'),
        waitSeconds: z.number().int().min(0).max(600).optional().default(0).describe('发送后原生等待秒数，0 表示不阻塞'),
      },
      annotations: WRITE_ANNOTATIONS,
    },
    async ({ sessionId, text, mode, imagePaths, waitSeconds }) => {
      try {
        if (text && text.trim().startsWith('/')) {
          throw new DshError(
            '检测到以 / 开头的 slash 命令，请改用 dsh_slash_command 工具，不要用 dsh_send 发送。',
            'dsh/use-slash-tool',
          );
        }
        let seqBefore = -1;
        if (waitSeconds > 0) {
          try {
            const st = await client.rpc('session/state', { request: { sessionId } });
            seqBefore = typeof st?.cursor === 'number' ? st.cursor : -1;
          } catch {}
        }
        const sent = await client.sendPrompt({ sessionId, text, mode, imagePaths });
        const waited = waitSeconds > 0
          ? await client.waitSession({ sessionId, timeoutSeconds: waitSeconds, afterSeq: seqBefore })
          : null;
        const out = { sent, waited };
        return okResult(JSON.stringify(out, null, 2), out);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'dsh_wait',
    {
      title: 'Wait for DSH Session Turn',
      description: '使用 DSH 原生服务端阻塞 RPC（session/wait）等待会话空闲、需要人工交互（审批/提问）或超时，直接返回增量助手回复与实时待处理交互项，无轮询开销。',
      inputSchema: {
        sessionId: z.string().describe('完整 sessionId'),
        timeoutSeconds: z.number().int().min(1).max(600).optional().default(60).describe('最长等待秒数（默认 60）'),
        afterSeq: z.number().int().optional().describe('仅返回此 seq 之后的增量助手回复'),
        maxMessages: z.number().int().min(1).max(100).optional().default(20),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args) => {
      try {
        const res = await client.waitSession(args);
        return okResult(JSON.stringify(res, null, 2), res);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'dsh_session_action',
    {
      title: 'Manage DSH Session Lifecycle',
      description: '管理会话生命周期：rename（改名）、fork（分叉）、cancel（取消当前 turn）、archive/unarchive（归档/恢复）、pin/unpin（置顶/取消置顶）、use_model（切换模型与推理力度）、use_mode（空白会话切模式）、resume_queue（恢复停止后的排队消息，DSH 0.4+）。',
      inputSchema: {
        sessionId: z.string().describe('完整 sessionId'),
        action: z.enum([
          'rename', 'fork', 'cancel', 'archive', 'unarchive',
          'pin', 'unpin', 'use_model', 'use_mode', 'resume_queue',
        ]),
        title: z.string().optional().describe('rename 时必填'),
        atSeq: z.number().int().optional().describe('fork 时可选截点 seq'),
        provider: z.string().optional().describe('use_model 时必填'),
        model: z.string().optional().describe('use_model 时必填'),
        reasoningEffort: z.string().optional().describe('use_model 时可选推理档位'),
        preset: z.string().optional().describe('use_mode 时必填'),
        forceStop: z.boolean().optional().default(false).describe('archive 时若会话仍在运行是否先停止'),
      },
      annotations: WRITE_ANNOTATIONS,
    },
    async (args) => {
      try {
        const { sessionId, action } = args;
        let data;
        switch (action) {
          case 'rename':
            if (!args.title) throw new DshError('rename 必须提供 title', 'dsh/invalid-arg');
            data = await client.rpc('session/rename', { request: { sessionId, title: args.title } });
            break;
          case 'fork': {
            const req = { sessionId };
            if (args.atSeq !== undefined) req.atSeq = args.atSeq;
            data = await client.rpc('session/fork', { request: req });
            break;
          }
          case 'cancel':
            data = await client.rpc('session/cancel', { request: { sessionId } });
            break;
          case 'archive': {
            const req = { sessionId };
            if (args.forceStop) req.stop = true;
            data = await client.rpc('workspace/archiveSession', { request: req });
            break;
          }
          case 'unarchive':
            data = await client.rpc('workspace/unarchiveSession', { request: { sessionId } });
            break;
          case 'pin':
            data = await client.rpc('workspace/pinSession', { request: { sessionId } });
            break;
          case 'unpin':
            data = await client.rpc('workspace/unpinSession', { request: { sessionId } });
            break;
          case 'use_model': {
            if (!args.provider || !args.model) throw new DshError('use_model 必须提供 provider 和 model', 'dsh/invalid-arg');
            const req = { sessionId, provider: args.provider, model: args.model };
            if (args.reasoningEffort) req.reasoningEffort = args.reasoningEffort;
            data = await client.rpc('session/selectModel', { request: req });
            break;
          }
          case 'use_mode':
            if (!args.preset) throw new DshError('use_mode 必须提供 preset', 'dsh/invalid-arg');
            data = await client.rpc('agentPresets/select', { agentId: sessionId, agentPreset: args.preset });
            break;
          case 'resume_queue':
            data = await client.rpc('session/resumeQueue', { request: { sessionId } });
            break;
        }
        return okResult(JSON.stringify({ ok: true, action, sessionId, data }, null, 2), { ok: true, action, sessionId, data });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'dsh_slash_command',
    {
      title: 'Execute DSH Slash Command',
      description: '通过人类命令通道（commands/execute）执行 DSH slash 命令（不触发模型 turn），如 /plan、/plan off、/goal <目标>、/compact、/permission read-only|workspace-write。切到 danger-full-access 必须先经用户明确授权并设 confirmDangerFullAccess=true。',
      inputSchema: {
        sessionId: z.string().describe('完整 sessionId'),
        command: z.string().describe('以 / 开头的命令，如 "/plan" 或 "/compact"'),
        confirmDangerFullAccess: z.boolean().optional().default(false)
          .describe('仅当用户明确要求关闭沙箱与审批（danger-full-access）时设为 true'),
      },
      annotations: WRITE_ANNOTATIONS,
    },
    async ({ sessionId, command, confirmDangerFullAccess }) => {
      try {
        const line = command.trim();
        if (!line.startsWith('/')) {
          throw new DshError('command 必须以 / 开头', 'dsh/invalid-arg');
        }
        if (/danger-full-access/i.test(line) && !confirmDangerFullAccess) {
          throw new DshError(
            '安全保护：切换 danger-full-access 会关闭沙箱与所有审批。必须先得到用户明确授权，再设 confirmDangerFullAccess=true。',
            'dsh/danger-confirmation-required',
          );
        }
        const val = await client.rpc('commands/execute', {
          agentId: sessionId,
          line,
          submittedAttachments: [],
        });
        const result = val?.result || {};
        if (result.kind === 'error') {
          throw new DshError(result.text || 'slash 命令执行失败', 'dsh/command-error');
        }
        const out = { ok: true, sessionId, command: line, text: result.text || '命令已执行' };
        return okResult(out.text, out);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'dsh_workspace_manage',
    {
      title: 'Manage DSH Workspaces',
      description: '管理工作区：add（注册本地目录为工作区）、rename（重命名）、set_directories（DSH 0.4+ 更新多目录工作区的目录列表）、archive_all_sessions（归档工作区全部会话）。',
      inputSchema: {
        action: z.enum(['add', 'rename', 'set_directories', 'archive_all_sessions']),
        path: z.string().optional().describe('add 时必填：本地目录路径'),
        createIfMissing: z.boolean().optional().default(false).describe('add 时若目录不存在是否自动创建'),
        workspaceId: z.string().optional().describe('rename / set_directories / archive_all_sessions 时必填'),
        title: z.string().optional().describe('rename 时必填'),
        directories: z.array(z.string()).optional().describe('set_directories 时必填：完整目录列表（首项为主目录）'),
      },
      annotations: WRITE_ANNOTATIONS,
    },
    async (args) => {
      try {
        let data;
        if (args.action === 'add') {
          if (!args.path) throw new DshError('add 必须提供 path', 'dsh/invalid-arg');
          const resolved = path.resolve(args.path);
          if (!fs.existsSync(resolved)) {
            if (args.createIfMissing) {
              fs.mkdirSync(resolved, { recursive: true });
            } else {
              throw new DshError(`目录不存在: ${resolved}`, 'dsh/invalid-path');
            }
          }
          data = await client.rpc('workspace/create', { request: { path: resolved } });
        } else if (args.action === 'rename') {
          if (!args.workspaceId || !args.title) throw new DshError('rename 必须提供 workspaceId 和 title', 'dsh/invalid-arg');
          data = await client.rpc('workspace/rename', { request: { workspaceId: args.workspaceId, title: args.title } });
        } else if (args.action === 'set_directories') {
          if (!args.workspaceId || !args.directories?.length) {
            throw new DshError('set_directories 必须提供 workspaceId 和非空 directories', 'dsh/invalid-arg');
          }
          await client.ensureWorkspacesLoaded(2000);
          const ws = client.getWorkspaces().workspaces.find((w) => w.workspaceId === args.workspaceId);
          if (!ws?.defaultEnvironmentId) {
            throw new DshError(
              '当前 DSH Host 未暴露多目录工作区 environmentId（需要 DSH 0.4.0+）或工作区不存在。',
              'dsh/unsupported-version',
            );
          }
          const resources = args.directories.map((d) => ({ kind: 'dir', path: path.resolve(d) }));
          data = await client.rpc('workspace/updateEnvironment', {
            request: { environmentId: ws.defaultEnvironmentId, resources },
          });
        } else if (args.action === 'archive_all_sessions') {
          if (!args.workspaceId) throw new DshError('archive_all_sessions 必须提供 workspaceId', 'dsh/invalid-arg');
          data = await client.rpc('workspace/archiveAllSessions', { request: { workspaceId: args.workspaceId } });
        }
        return okResult(JSON.stringify(data, null, 2), data);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  // ── 5. Security-Gated / High-Risk Tools ────────────────────────────────

  server.registerTool(
    'dsh_respond_interaction',
    {
      title: 'Respond to DSH Approval or Question (Requires Explicit User Consent)',
      description:
        '应答 DSH 的待审批项（approval）或待回答问题（question，含 plan-review 与 CUA 授权）。硬性安全要求：仅可在用户已明确同意/给出答案后调用（或引导用户在侧边栏 DSH Console 面板亲自点击，无需模型代点）。',
      inputSchema: {
        kind: z.enum(['approval', 'question']),
        sessionId: z.string().describe('完整 sessionId'),
        userConfirmed: z.boolean().describe('必须为 true，确认已获得用户明确授权或明确回答'),
        eventId: z.string().optional().describe('来自 dsh_pending_interactions 的实时 eventId'),
        decision: z.enum(['allowed-once', 'rejected']).optional().describe('kind=approval 时必填'),
        callId: z.string().optional().describe('kind=question 时可选（用于 continued 状态问题兜底）'),
        answers: z.array(z.object({
          id: z.string(),
          selected: z.array(z.string()).default([]),
          custom: z.string().optional(),
        })).optional().describe('kind=question 时必填，对应每个问题 id 的选项标签或自定义回答'),
      },
      annotations: DESTRUCTIVE_ANNOTATIONS,
    },
    async (args) => {
      try {
        if (!args.userConfirmed) {
          throw new DshError(
            '拒绝执行：必须先向用户展示审批/提问详情并获得明确确认，或在侧边栏 DSH Console 中由用户本人点击。',
            'dsh/consent-required',
          );
        }
        let res;
        if (args.kind === 'approval') {
          if (!args.eventId || !args.decision) {
            throw new DshError('approval 必须提供 eventId 和 decision', 'dsh/invalid-arg');
          }
          res = await client.answerApproval(args.sessionId, args.eventId, args.decision);
        } else {
          if (!args.answers?.length) {
            throw new DshError('question 必须提供 answers 数组', 'dsh/invalid-arg');
          }
          res = await client.answerQuestion({
            sessionId: args.sessionId,
            eventId: args.eventId || null,
            callId: args.callId || null,
            answers: args.answers,
          });
        }
        return okResult(JSON.stringify(res, null, 2), res);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'dsh_configure_model',
    {
      title: 'Configure OpenAI-Compatible Model Provider',
      description:
        '在 DSH 中配置 OpenAI / Anthropic / Google 兼容模型提供方（或仅用 discoverOnly 探测接口模型）。出于安全考虑，密钥仅通过环境变量名 apiKeyEnvVar 读取，切勿把明文密钥放进参数。',
      inputSchema: {
        id: z.string().describe('提供方路由 ID（小写字母+数字+短横线，如 my-gateway）'),
        baseUrl: z.string().describe('接口 Base URL，如 https://gateway.example/v1'),
        api: z.enum(['openai-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai'])
          .optional().default('openai-completions'),
        apiKeyEnvVar: z.string().optional().describe('存放 API Key 的环境变量名（如 DSH_MODEL_API_KEY），不传明文'),
        model: z.string().optional().describe('模型 ID（省略时自动探测；若接口返回多个须显式指定）'),
        name: z.string().optional(),
        displayName: z.string().optional(),
        contextWindow: z.number().int().positive().optional(),
        maxTokens: z.number().int().positive().optional(),
        vision: z.boolean().optional().default(false),
        discoverOnly: z.boolean().optional().default(false),
        force: z.boolean().optional().default(false),
      },
      annotations: DESTRUCTIVE_ANNOTATIONS,
    },
    async (args) => {
      try {
        const res = await client.addModelProvider(args);
        return okResult(JSON.stringify(res, null, 2), res);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'dsh_job_kill',
    {
      title: 'Kill DSH Background Job',
      description: '终止指定 DSH 会话中正在运行的后台 shell 任务。',
      inputSchema: {
        sessionId: z.string(),
        jobId: z.string(),
      },
      annotations: DESTRUCTIVE_ANNOTATIONS,
    },
    async ({ sessionId, jobId }) => {
      try {
        const res = await client.rpc('job/kill', { request: { sessionId, jobId } });
        return okResult(JSON.stringify({ ok: true, sessionId, jobId, res }, null, 2), { ok: true, sessionId, jobId, res });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'dsh_raw_rpc',
    {
      title: 'Raw DSH Typert RPC Escape Hatch',
      description: '高级兜底工具：直接调用任意 DSH Typert Remote 一元端点（mode=unary）或一次性抓取流端点（mode=stream），用于探测未来新版本接口。',
      inputSchema: {
        method: z.string().describe('端点名，如 "session/projections" 或 "agentPresets/list"'),
        args: z.record(z.string(), z.unknown()).optional().default({}).describe('传给 Typert payload.args 的对象'),
        mode: z.enum(['unary', 'stream']).optional().default('unary'),
        streamTimeoutMs: z.number().int().min(200).max(15000).optional().default(3000),
        maxStreamItems: z.number().int().min(1).max(100).optional().default(20),
      },
      annotations: DESTRUCTIVE_ANNOTATIONS,
    },
    async ({ method, args, mode, streamTimeoutMs, maxStreamItems }) => {
      try {
        const res = mode === 'stream'
          ? await client.collectStream(method, args || {}, { timeoutMs: streamTimeoutMs, maxItems: maxStreamItems })
          : await client.rpc(method, args || {});
        return okResult(JSON.stringify(res, null, 2), { method, mode, value: res });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  // ── 6. App-Only Tools (Hidden from LLM; callable ONLY by human in MCP App UI) ──

  registerAppTool(
    server,
    'app_snapshot',
    {
      title: 'App Snapshot',
      description: 'Internal UI refresh snapshot (zero-waste cached path).',
      inputSchema: {
        forceRefresh: z.boolean().optional().default(false),
      },
      annotations: READ_ONLY_ANNOTATIONS,
      _meta: APP_ONLY_META,
    },
    async ({ forceRefresh = false } = {}) => {
      try {
        const snap = await buildSnapshot(null, Boolean(forceRefresh));
        return okResult('ok', snap);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  registerAppTool(
    server,
    'app_session_detail',
    {
      title: 'App Session Detail',
      description: 'Fetch session timeline (from live WS session/follow cache), streaming assistant text, pending interactions, and jobs.',
      inputSchema: {
        sessionId: z.string(),
        includeThinking: z.boolean().optional().default(false),
        includeToolResults: z.boolean().optional().default(false),
        limit: z.number().int().min(1).max(200).optional().default(100),
        includeJobs: z.boolean().optional().default(false),
      },
      annotations: READ_ONLY_ANNOTATIONS,
      _meta: APP_ONLY_META,
    },
    async ({ sessionId, includeThinking, includeToolResults, limit, includeJobs }) => {
      try {
        const detail = await client.getSessionDetailCached({
          sessionId,
          includeThinking,
          includeToolResults,
          limit,
          includeJobs,
        });
        return okResult('ok', detail);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  registerAppTool(
    server,
    'app_wait_update',
    {
      title: 'App Event-Driven Wait Update',
      description: 'Long-poll on the server WS event bus until DSH state or live session stream changes (zero idle polling).',
      inputSchema: {
        sinceVersion: z.number().int().min(0).default(0),
        sessionId: z.string().optional(),
        includeThinking: z.boolean().optional().default(false),
        includeToolResults: z.boolean().optional().default(false),
        limit: z.number().int().min(1).max(200).optional().default(100),
        timeoutMs: z.number().int().min(500).max(25000).optional().default(18000),
      },
      annotations: READ_ONLY_ANNOTATIONS,
      _meta: APP_ONLY_META,
    },
    async ({ sinceVersion, sessionId, includeThinking, includeToolResults, limit, timeoutMs }) => {
      try {
        // Attach session/follow right away so live tokens wake this waiter in <5ms
        if (sessionId) {
          client.ensureSessionFollowed(sessionId, { waitReadyMs: 0 }).catch(() => {});
        }
        const wake = await client.waitForChange(sinceVersion, {
          sessionId: sessionId || null,
          timeoutMs,
        });
        if (!wake.changed) {
          return okResult('idle', {
            changed: false,
            version: client.version,
          });
        }
        const scopes = wake.scopes || [];
        const needSnapshot = scopes.some((s) => (
          s === 'global' || s === 'immediate' || s === 'sessions'
          || s === 'workspaces' || s === 'interactions' || s === 'connection'
        ));
        const needDetail = Boolean(sessionId) && (
          needSnapshot || scopes.includes(`session:${sessionId}`)
        );
        const [snapshot, detail] = await Promise.all([
          needSnapshot ? buildSnapshot(null, false) : Promise.resolve(null),
          needDetail
            ? client.getSessionDetailCached({
                sessionId,
                includeThinking,
                includeToolResults,
                limit,
                includeJobs: false,
              }).catch(() => null)
            : Promise.resolve(null),
        ]);
        return okResult('updated', {
          changed: true,
          version: client.version,
          scopes,
          ...(snapshot ? { snapshot } : {}),
          ...(detail ? { detail } : {}),
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  registerAppTool(
    server,
    'app_decide_approval',
    {
      title: 'App Approve or Reject',
      description: 'Human-initiated approval decision from the DSH Console UI.',
      inputSchema: {
        sessionId: z.string(),
        eventId: z.string(),
        decision: z.enum(['allowed-once', 'rejected']),
      },
      annotations: DESTRUCTIVE_ANNOTATIONS,
      _meta: APP_ONLY_META,
    },
    async ({ sessionId, eventId, decision }) => {
      try {
        const res = await client.answerApproval(sessionId, eventId, decision);
        return okResult('ok', res);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  registerAppTool(
    server,
    'app_answer_question',
    {
      title: 'App Answer Question',
      description: 'Human-initiated user-questions / plan-review answer from the DSH Console UI.',
      inputSchema: {
        sessionId: z.string(),
        eventId: z.string().optional(),
        callId: z.string().optional(),
        answers: z.array(z.object({
          id: z.string(),
          selected: z.array(z.string()).default([]),
          custom: z.string().optional(),
        })),
      },
      annotations: WRITE_ANNOTATIONS,
      _meta: APP_ONLY_META,
    },
    async ({ sessionId, eventId, callId, answers }) => {
      try {
        const res = await client.answerQuestion({
          sessionId,
          eventId: eventId || null,
          callId: callId || null,
          answers,
        });
        return okResult('ok', res);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  registerAppTool(
    server,
    'app_quick_send',
    {
      title: 'App Quick Send',
      description: 'Send a prompt directly from the DSH Console UI.',
      inputSchema: {
        sessionId: z.string(),
        text: z.string(),
        mode: z.enum(['queue', 'steer']).optional().default('queue'),
      },
      annotations: WRITE_ANNOTATIONS,
      _meta: APP_ONLY_META,
    },
    async ({ sessionId, text, mode }) => {
      try {
        const res = await client.sendPrompt({ sessionId, text, mode });
        return okResult('ok', res);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  registerAppTool(
    server,
    'app_quick_create',
    {
      title: 'App Quick Create Session',
      description: 'Create a new DSH session from the Console UI.',
      inputSchema: {
        workspaceId: z.string().optional(),
        cwd: z.string().optional(),
        preset: z.string().optional().default('standard'),
        initialPrompt: z.string().optional(),
      },
      annotations: WRITE_ANNOTATIONS,
      _meta: APP_ONLY_META,
    },
    async ({ workspaceId, cwd, preset, initialPrompt }) => {
      try {
        const created = await client.createSession({
          workspaceId: workspaceId || null,
          cwd: cwd || null,
          preset: preset || 'standard',
        });
        if (initialPrompt && initialPrompt.trim()) {
          await client.sendPrompt({ sessionId: created.sessionId, text: initialPrompt.trim(), mode: 'queue' });
        }
        return okResult('ok', created);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  registerAppTool(
    server,
    'app_quick_control',
    {
      title: 'App Quick Session Control',
      description: 'Cancel, archive, unarchive, resume queue, or execute safe slash commands (/plan, /plan off, /compact) from the Console UI.',
      inputSchema: {
        sessionId: z.string(),
        action: z.enum(['cancel', 'archive', 'unarchive', 'resume_queue', 'plan_on', 'plan_off', 'compact']),
      },
      annotations: WRITE_ANNOTATIONS,
      _meta: APP_ONLY_META,
    },
    async ({ sessionId, action }) => {
      try {
        let data;
        if (action === 'cancel') {
          data = await client.rpc('session/cancel', { request: { sessionId } });
        } else if (action === 'archive') {
          data = await client.rpc('workspace/archiveSession', { request: { sessionId } });
        } else if (action === 'unarchive') {
          data = await client.rpc('workspace/unarchiveSession', { request: { sessionId } });
        } else if (action === 'resume_queue') {
          data = await client.rpc('session/resumeQueue', { request: { sessionId } });
        } else {
          const line = action === 'plan_on' ? '/plan' : (action === 'plan_off' ? '/plan off' : '/compact');
          data = await client.rpc('commands/execute', { agentId: sessionId, line, submittedAttachments: [] });
        }
        return okResult('ok', { ok: true, action, sessionId, data });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  return server;
}

// ── CLI Entrypoint ───────────────────────────────────────────────────────

async function main() {
  const client = new DshHostClient();
  client.startBackgroundSync();

  const server = createDshMcpServer(client);
  const transport = new StdioServerTransport();

  const shutdown = () => {
    client.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  await server.connect(transport);
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isDirectRun) {
  main().catch((err) => {
    process.stderr.write(`[dsh-mcp] fatal: ${err?.stack || err}\n`);
    process.exit(1);
  });
}
