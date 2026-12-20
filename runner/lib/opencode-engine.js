import path from 'node:path';
import { lstat, mkdir, realpath } from 'node:fs/promises';

const MODEL = { providerID: 'station', id: 'assigned' };
const MAX_RUNTIME_MS = 10 * 60_000;
const MAX_REPLY = 8_500; // Bound the existing IPC/internal state request, not the model context.
const eventTypes = [
  'session.step.started', 'session.step.ended', 'session.text.delta', 'session.text.ended',
  'session.reasoning.delta', 'session.tool.input.started', 'session.tool.called',
  'session.tool.success', 'session.tool.failed', 'permission.asked',
  'session.compaction.started', 'session.compaction.ended', 'session.compaction.failed', 'session.execution.succeeded', 'session.execution.failed', 'session.execution.interrupted',
];

function failure(message, code = 'opencode_failed') {
  return Object.assign(new Error(message), { code });
}

export function gatewayEndpoint(value) {
  let url;
  try { url = new URL(value); } catch { throw failure('OpenCode 未收到工位的 LiteLLM 地址'); }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw failure('OpenCode 网关地址不符合工位策略');
  }
  const pathname = url.pathname.replace(/\/+$/, '');
  url.pathname = pathname.endsWith('/v1') ? pathname : pathname + '/v1';
  return url.href;
}

export function reasoningPayload(profile, effort = 'auto') {
  if (effort === 'auto') return {};
  if (profile === 'deepseek-v4' && ['off', 'low', 'high', 'max'].includes(effort)) {
    return { reasoning_effort: effort === 'off' ? 'none' : effort,
      thinking: { type: effort === 'off' ? 'disabled' : 'enabled' } };
  }
  if (profile === 'qwen-template' && ['off', 'on'].includes(effort)) {
    return { chat_template_kwargs: { enable_thinking: effort === 'on' } };
  }
  throw failure('当前已分配模型未核准此推理档位；未向网关发送');
}

export function parseOpenCodeCommand(input) {
  const hit = /^\/(plan|build|compact)(?=\s|$)\s*([\s\S]*)$/.exec(input.trim());
  if (!hit) {
    if (/^\/[a-z][a-z-]*(?:\s|$)/i.test(input.trim())) throw failure('不支持这个斜杠命令；输入 /help 查看');
    return { kind: 'prompt', agent: 'build', text: input };
  }
  if (hit[1] === 'compact' && !hit[2]) return { kind: 'compact' };
  if (hit[1] !== 'compact' && hit[2]) return { kind: 'prompt', agent: hit[1], text: hit[2] };
  throw failure(hit[1] === 'compact' ? '/compact 不接收参数' : `/${hit[1]} 后需要填写任务内容`);
}

export function restrictedModelFetch(base, model, transport = globalThis.fetch, effortBody = {}) {
  const endpoint = base + '/chat/completions';
  return async (input, init) => {
    const req = new Request(input, init);
    // Never send discovery, telemetry, a redirect, or model data to another endpoint.
    if (req.method !== 'POST' || req.url !== endpoint) throw failure('OpenCode blocked a non-gateway request');
    const json = await req.clone().json();
    if (json?.model !== model) throw failure('OpenCode rejected a model outside the FDE assignment');
    if (!Object.keys(effortBody).length) return transport(req, { redirect: 'error' });
    const headers = new Headers(req.headers);
    headers.delete('content-length');
    return transport(new Request(req.url, { method: 'POST', headers, signal: req.signal,
      body: JSON.stringify({ ...json, ...effortBody }),
    }), { redirect: 'error' });
  };
}

export function openCodeConfig(baseURL, assignedModel, metadata = {}) {
  const context = Math.min(metadata.contextWindowTokens || 32_768, 128_000);
  const output = Math.min(metadata.maxOutputTokens || 2048, 8192, Math.floor(context / 4));
  const rule = (action, resource, effect) => ({ action, resource, effect });
  return {
    model: 'station/assigned', small_model: 'station/assigned', default_agent: 'build',
    update: 'disable', share: 'disabled', lsp: false, formatter: false,
    snapshots: false, warming: false, websearch: false, automations: false,
    experimental: { full_codemode: false, project_overlay: false },
    providers: { station: {
      name: 'FDE LiteLLM',
      package: '@opencode/ai/providers/openai-compatible',
      settings: { baseURL, apiKey: 'erix-placeholder', encoding: 'none' },
      models: { assigned: {
        modelID: assignedModel, name: assignedModel, limit: { context, output },
        capabilities: { tools: true },
      } },
    } },
    policies: [
      rule('provider.use', '*', 'deny'), rule('provider.use', 'station', 'allow'),
      // Integration.use is necessary for host-defined providers; provider + HTTP both enforce a single route.
      ...['integration.connect', 'mcp.use', 'skill.use', 'plugin.use', 'websearch.use',
        'experimental.permission.save', 'experimental.server.pair'].map((action) => rule(action, '*', 'deny')),
      rule('plugin.use', GUARD_ID, 'allow'),
      ...['shell', 'external_directory', 'subagent', 'webfetch', 'websearch', 'execute', 'opencode_worktree_remove']
        .map((action) => rule('tool.use', action + ':*', 'deny')),
    ],
    permissions: [
      rule('*', '*', 'deny'),
      ...['read', 'list', 'glob', 'grep', 'edit'].map((action) => rule(action, '*', 'allow')),
      ...['**/.git/**', '**/.env', '**/.env.*', '**/*.pem', '**/*.key'].flatMap((resource) =>
        ['read', 'edit'].map((action) => rule(action, resource, 'deny'))),
    ],
  };
}

async function privateDirectory(directory) {
  await mkdir(directory, { mode: 0o700, recursive: true });
  const stat = await lstat(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0 || stat.uid !== process.getuid()) {
    throw failure('OpenCode 会话目录不是 Runner 私有目录');
  }
  return directory;
}

const GUARD_ID = 'station.workspace-boundary';
const READ_ONLY_TOOLS = new Set(['read', 'glob', 'grep', 'list']);
const EDIT_TOOLS = new Set(['edit', 'write']);

function blockedName(name) {
  return /^\.(?:git|ssh|aws|erix|opencode|env(?:\..*)?|npmrc|git-credentials)$/i.test(name)
    || /\.(pem|key|pfx|p12)$/i.test(name);
}

export async function assertToolPath(root, input, { allowCreate = false } = {}) {
  if (typeof input !== 'string' || input.length === 0 || input.includes('\0')) throw failure('Invalid workspace path');
  const selected = path.resolve(root, input);
  const segments = path.relative(root, selected).split(path.sep).filter(Boolean);
  if (segments[0] === '..' || path.isAbsolute(path.relative(root, selected)) || segments.some(blockedName)) {
    throw failure('Station denied this project path');
  }
  let current = root;
  for (let i = 0; i < segments.length; i++) {
    current = path.join(current, segments[i]);
    const st = await lstat(current).catch((error) => {
      if (error?.code === 'ENOENT' && allowCreate && i === segments.length - 1) return null;
      throw failure('Station could not verify this project path');
    });
    if (st && (st.isSymbolicLink() || (st.isFile() && st.nlink !== 1) || (!st.isDirectory() && !st.isFile()))) {
      throw failure('Station denied a linked or non-regular project path');
    }
  }
  return selected;
}

export function workspaceBoundary(directory, plan, ToolError) {
  let installed = false;
  const allowed = name => READ_ONLY_TOOLS.has(name) || (!plan && EDIT_TOOLS.has(name));
  const plugin = {
    id: GUARD_ID,
    async setup(ctx) {
      if (ctx.location.directory !== directory) return;
      const transform = await ctx.tool.transform(editor => {
        for (const info of editor.list()) if (!allowed(info.id)) editor.remove(info.id);
      });
      const hook = await ctx.tool.hook('execute.before', async event => {
        try {
          if (event.codemode || !allowed(event.tool) || event.agent === 'plan' && EDIT_TOOLS.has(event.tool)) {
            throw failure('Station denied this OpenCode tool');
          }
          const input = event.input;
          if (!input || typeof input !== 'object') throw failure('Invalid workspace tool arguments');
          const defaultPath = ['glob', 'grep', 'list'].includes(event.tool) ? '.' : undefined;
          await assertToolPath(directory, input.path ?? defaultPath, { allowCreate: event.tool === 'write' });
        } catch {
          throw new ToolError({ message: 'Station denied this tool or path; it must be an allowed file in the current project.' });
        }
      });
      const after = await ctx.tool.hook('execute.after', async event => {
        if (event.status !== 'completed' || event.tool !== 'grep') return;
        // Recursive search may find entries other than the requested root. Never
        // send excerpts to the model unless each reported file also passes the boundary.
        try {
          if (!Array.isArray(event.result.output)) throw failure('Unverified search result');
          await Promise.all(event.result.output.map(match => assertToolPath(directory, match?.entry?.path)));
        } catch {
          event.result = { output: [], content: [{ type: 'text', text:
            'Station blocked search excerpts from an unverified path. Search a narrower folder.' }] };
        }
      });
      installed = true;
      return async () => { installed = false; await after.dispose(); await hook.dispose(); await transform.dispose(); };
    },
  };
  return { plugin, ready: () => installed };
}

async function nativeHome(notesDir, sessionId) {
  const root = path.dirname(notesDir ?? '');
  if (path.basename(root) !== sessionId || path.basename(notesDir ?? '') !== 'notes') {
    throw failure('OpenCode 会话卷不可用，未启动请求');
  }
  const canonical = await realpath(root);
  if (canonical !== root) throw failure('OpenCode 会话卷不允许使用链接');
  // Under the worker-writable notes mount; never inside the repository.
  if (await realpath(notesDir) !== notesDir) throw failure('OpenCode 会话目录不允许使用链接');
  return privateDirectory(path.join(notesDir, '.station-opencode-v2'));
}

function safeToken(n) { return Number.isSafeInteger(n) && n > 0 ? n : 0; }

export function createOpenCodeContextReporter(host, sessionId, contextWindow, emit) {
  let inFlight;
  let stopped = false;
  let lastAt = -Infinity;
  let lastPayload;
  let epoch = 0;
  let timer;
  function publish(value) {
    const key = JSON.stringify(value);
    if (key === lastPayload || stopped) return;
    lastPayload = key;
    emit('context_usage', value);
  }
  function pending() {
    epoch++;
    publish({ source: 'pending', used_tokens: null, limit_tokens: contextWindow || null });
  }
  async function sample(force = false) {
    if (inFlight) {
      if (!force) return inFlight;
      await inFlight;
      return sample(true);
    }
    if (stopped || !force && Date.now() - lastAt < 4_000) return;
    lastAt = Date.now();
    const startedEpoch = epoch;
    const request = (async () => {
      try {
        const snapshot = await host.experimental.session.contextUsage(
          { sessionID: sessionId, topItems: 1, includeText: false },
          { signal: AbortSignal.timeout(1700) },
        );
        if (snapshot?.sessionID !== sessionId || epoch !== startedEpoch) return;
        const raw = snapshot.estimatedTotal;
        const used = Number.isSafeInteger(raw) && raw > 0 ? raw : null;
        publish({
          source: used === null ? 'pending' : 'estimated',
          used_tokens: used,
          limit_tokens: safeToken(snapshot.window?.limit) || contextWindow || null,
          compactions: safeToken(snapshot.compactionCount),
        });
      } catch {
        // A metrics timeout may not interrupt a turn or claim zero usage.
      }
    })();
    inFlight = request;
    try { await request; } finally { if (inFlight === request) inFlight = null; }
  }
  return {
    start() {
      if (timer) return;
      void sample(true);
      timer = setInterval(() => void sample(), 4_000);
      timer.unref?.();
    },
    sample,
    pending,
    stop() { stopped = true; clearInterval(timer); },
  };
}

async function runNativeTurn(host, id, { command, signal, onEvent, contextWindow }) {
  signal.throwIfAborted();
  const stream = new AbortController();
  const context = createOpenCodeContextReporter(host, id, contextWindow, onEvent);
  const states = new Map();
  const tools = new Map();
  const usage = { input_tokens: 0, output_tokens: 0 };
  let rounds = 0;
  let terminal;
  let lastFinish;
  let compacted = false;
  let readyResolve, readyReject;
  const ready = new Promise((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
  const onAbort = () => {
    void host.sessions.interrupt({ sessionID: id }, { signal: AbortSignal.timeout(2000) }).catch(() => {});
    stream.abort(signal.reason);
  };
  signal.addEventListener('abort', onAbort, { once: true });

  const receive = (async () => {
    try {
      for await (const event of host.events.subscribe({ types: eventTypes }, { signal: stream.signal })) {
        const d = event.data;
        if (event.type === 'server.connected') readyResolve();
        if (d?.sessionID !== id) continue;
        switch (event.type) {
          case 'session.step.started':
            rounds += 1;
            onEvent('round_start', { round: rounds });
            break;
          case 'session.step.ended': {
            lastFinish = d.finish;
            const single = { input_tokens: safeToken(d.tokens?.input), output_tokens: safeToken(d.tokens?.output) };
            usage.input_tokens += single.input_tokens; usage.output_tokens += single.output_tokens;
            onEvent('usage', { usage: single, round: rounds, context_window: contextWindow });
            void context.sample();
            break;
          }
          case 'session.text.delta': onEvent('assistant_delta', { text: d.delta }); break;
          case 'session.reasoning.delta': onEvent('reasoning_delta', { text: d.delta }); break;
          case 'session.text.ended':
            if (d.text) states.set(`${d.assistantMessageID}:${d.ordinal}`, d.text);
            break;
          case 'session.tool.input.started': tools.set(d.assistantMessageID + ':' + d.id, d.name ?? 'opencode'); break;
          case 'session.tool.called':
            onEvent('tool_use', { tool_call_id: d.assistantMessageID + ':' + d.id, round: rounds, name: tools.get(d.assistantMessageID + ':' + d.id) ?? 'opencode', input: {} });
            break;
          case 'session.tool.success':
          case 'session.tool.failed':
            onEvent('tool_result', { tool_call_id: d.assistantMessageID + ':' + d.id, round: rounds, is_error: event.type.endsWith('failed'), result_digest: '' });
            break;
          case 'permission.asked':
            // Never grant OpenCode permission outside Station's existing review workflow.
            await host.sessions.interrupt({ sessionID: id }, { signal: AbortSignal.timeout(2000) }).catch(() => {});
            throw failure('OpenCode 试用不允许这项工具权限');
          case 'session.compaction.started': context.pending(); break;
          case 'session.compaction.ended':
          case 'session.compaction.failed': {
            if (d.reason === 'manual') compacted = event.type.endsWith('ended');
            void context.sample(true);
            const single = { input_tokens: safeToken(d.tokens?.input), output_tokens: safeToken(d.tokens?.output) };
            usage.input_tokens += single.input_tokens; usage.output_tokens += single.output_tokens;
            onEvent('usage', { usage: single, round: rounds, context_window: contextWindow });
            break;
          }
          case 'session.execution.succeeded':
          case 'session.execution.failed':
          case 'session.execution.interrupted':
            terminal = event.type;
            return;
        }
      }
    } catch (error) {
      readyReject(error);
      throw error;
    } finally {
      if (!terminal) readyReject(failure('OpenCode 事件流关闭'));
    }
  })();
  // A startup or server connection error can win before the prompt is sent.
  receive.catch(() => {});
  const abort = new Promise((_, reject) => stream.signal.addEventListener('abort',
    () => reject(stream.signal.reason ?? failure('OpenCode 中止')), { once: true }));
  try {
    await Promise.race([ready, abort]);
    if (command.kind === 'compact') {
      await host.sessions.compact({ sessionID: id, delivery: 'queue' }, { signal });
    } else {
      await host.sessions.prompt({ sessionID: id, text: command.text, delivery: 'queue' }, { signal });
    }
    context.start();
    await Promise.race([receive, abort]);
    await context.sample(true);
    if (terminal !== 'session.execution.succeeded' || ['error', 'content-filter'].includes(lastFinish)) {
      throw failure('OpenCode 未完成；请检查工位配置或 LiteLLM，未切换到其他模型');
    }
    if (command.kind === 'compact' && !compacted) throw failure('OpenCode 未确认上下文压缩；未重复执行');
    const text = command.kind === 'compact' ? 'OpenCode 已压缩当前会话上下文。' : [...states.values()].join('\n\n');
    return { finalText: Array.from(text).slice(0, MAX_REPLY).join(''), usage, rounds,
      termination: { reason: lastFinish === 'length' ? 'max_tokens' : 'end_turn' } };
  } catch (error) {
    error.usage = usage;
    error.rounds = rounds;
    throw error;
  } finally {
    context.stop();
    stream.abort();
    signal.removeEventListener('abort', onAbort);
    await receive.catch(() => {});
  }
}

export async function runOpenCode({ msg, store, abortSignal, onEvent, createHost, transport }) {
  if (!msg.session_id || !msg.run_id || typeof msg.task !== 'string' || !msg.task.trim()) {
    throw failure('OpenCode 只支持新建的 FDE 工作会话');
  }
  if (msg.attachments?.length) throw failure('OpenCode 试用仅支持文本任务，不支持附件');
  const assigned = msg.models?.main?.model;
  if (typeof assigned !== 'string' || !assigned || assigned.length > 240) {
    throw failure('OpenCode 未收到已分配的 LiteLLM 主模型；不会回退到默认或外部模型');
  }
  const signal = AbortSignal.any([abortSignal, AbortSignal.timeout(MAX_RUNTIME_MS)]);
  signal.throwIfAborted();
  const base = gatewayEndpoint(msg.model_gateway);
  const command = parseOpenCodeCommand(msg.task);
  const effort = reasoningPayload(Object.hasOwn(msg.model_reasoning_profiles ?? {}, assigned)
    ? msg.model_reasoning_profiles[assigned] : null, msg.agent_reasoning);
  const before = (await store.loadRunState(msg.session_id))?.openCode;
  if (before?.runId === msg.run_id) {
    if (before.phase === 'completed' && before.result) return before.result;
    // An uncertain run may already have edited files. Never issue the same prompt again.
    throw failure('上一执行尝试结果未确认，未再次执行；请先检查工作目录', 'opencode_uncertain');
  }

  const home = await nativeHome(msg.notes_dir, msg.session_id);
  const db = path.join(home, 'session.sqlite');
  if (before?.id) {
    const saved = await lstat(db).catch(() => null);
    if (!saved?.isFile() || saved.isSymbolicLink()) throw failure('OpenCode 会话数据不可用，未重建或切换引擎');
  }
  // This dedicated worker exits after its run. No global credentials or project OpenCode configs are loaded.
  for (const name of Object.keys(process.env)) {
    if (/^OPENCODE_/i.test(name)) delete process.env[name];
  }
  Object.assign(process.env, {
    HOME: home, XDG_CONFIG_HOME: home, XDG_DATA_HOME: home, XDG_STATE_HOME: home, XDG_CACHE_HOME: home,
  });
  const directory = await realpath(msg.cwd);
  if (directory !== path.resolve(msg.cwd)) throw failure('OpenCode 不允许以符号链接作为项目根目录');
  const sdk = await import('@opencode/sdk');
  const create = createHost ?? sdk.OpenCode.create;
  const boundary = workspaceBoundary(directory, command.agent === 'plan', sdk.Tool.Error);
  const cfg = openCodeConfig(base, assigned, {
    contextWindowTokens: safeToken(msg.models.main.context_window),
    maxOutputTokens: safeToken(msg.models.main.max_output_tokens),
  });
  if (command.agent === 'plan') cfg.policies.push({ action: 'tool.use', resource: 'edit:*', effect: 'deny' });
  const host = await create({
    database: { path: db }, models: { fetch: false, snapshot: false }, plugins: [boundary.plugin],
    config: { directory: home, project: false, claude: false, content: JSON.stringify(cfg) },
    instructions: { claude: false }, fs: { filewatcher: false, fff: false },
    fetch: restrictedModelFetch(base, assigned, async (request, init) => {
      // The SDK activates in-process tools lazily on first prompt. No model sees any
      // input, and can therefore request no tool, unless this exact project guard is live.
      if (!boundary.ready()) throw failure('OpenCode 工作区保护未加载，未发出模型请求');
      return (transport ?? globalThis.fetch)(request, init);
    }, effort),
    log: { level: 'error', emit: () => {} }, // Never log raw provider tokens, input or gateway bodies.
  });
  try {
    const session = before?.id
      ? await host.sessions.get({ sessionID: before.id }, { signal })
      : await host.sessions.create({ location: { directory }, model: MODEL, title: 'FDE Station' }, { signal });
    if (!session?.id || session.location?.directory !== directory) throw failure('OpenCode 会话与工作目录不一致');
    await host.sessions.switchModel({ sessionID: session.id, model: MODEL }, { signal });
    if (command.kind === 'prompt') await host.sessions.switchAgent({ sessionID: session.id, agent: command.agent }, { signal });
    await store.saveRunState(msg.session_id, { openCode: { id: session.id, runId: msg.run_id, phase: 'started' } });
    const result = await runNativeTurn(host, session.id, {
      command, signal, onEvent, contextWindow: cfg.providers.station.models.assigned.limit.context,
    });
    await store.saveRunState(msg.session_id, { openCode: { id: session.id, runId: msg.run_id, phase: 'completed', result } });
    return result;
  } finally {
    await host.close().catch(() => {});
  }
}
