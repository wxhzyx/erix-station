import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, symlink, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { gatewayEndpoint, restrictedModelFetch, runOpenCode, reasoningPayload, parseOpenCodeCommand, createOpenCodeContextReporter } from '../lib/opencode-engine.js';

test('model egress permits only the assigned LiteLLM endpoint, exact method and model, and refuses redirects', async () => {
  const base = gatewayEndpoint('http://litellm.invalid:4000');
  const sent = [];
  const fetch = restrictedModelFetch(base, 'deepseek-flash', async (req, opts) => {
    sent.push([req.url, opts.redirect]); return new Response('mock');
  });
  const post = (model) => ({ method: 'POST', body: JSON.stringify({ model }) });
  await assert.rejects(fetch('https://api.example.test/v1/chat/completions', post('deepseek-flash')), /non-gateway/);
  await assert.rejects(fetch(base + '/models'), /non-gateway/);
  await assert.rejects(fetch(base + '/chat/completions', post('another')), /outside/);
  assert.equal(await (await fetch(base + '/chat/completions', post('deepseek-flash'))).text(), 'mock');
  assert.deepEqual(sent, [[base + '/chat/completions', 'error']]);
  for (const u of ['file:///tmp/test', 'https://user:secret@gateway.test', 'https://gateway.test/?q=1']) {
    assert.throws(() => gatewayEndpoint(u));
  }
});

test('slash command and model-specific reasoning stay within a fixed allowlist', async () => {
  assert.deepEqual(parseOpenCodeCommand('/plan explain file'), { kind: 'prompt', agent: 'plan', text: 'explain file' });
  assert.deepEqual(parseOpenCodeCommand('/build fix file'), { kind: 'prompt', agent: 'build', text: 'fix file' });
  assert.deepEqual(parseOpenCodeCommand('/compact'), { kind: 'compact' });
  assert.equal(parseOpenCodeCommand('read /tmp/test').text, 'read /tmp/test');
  assert.throws(() => parseOpenCodeCommand('/run arbitrary command'), /不支持/);
  assert.throws(() => parseOpenCodeCommand('/plan'), /需要/);
  assert.throws(() => reasoningPayload(null, 'max'), /未核准/);
  assert.deepEqual(reasoningPayload('qwen-template', 'off'), { chat_template_kwargs: { enable_thinking: false } });
  assert.throws(() => reasoningPayload('qwen-template', 'max'), /未核准/);
  let body;
  const f = restrictedModelFetch('https://gw.test/v1', 'deepseek-flash', async req => {
    body = await req.json(); return new Response('ok');
  }, reasoningPayload('deepseek-v4', 'max'));
  await f('https://gw.test/v1/chat/completions', {method:'POST',
    body:JSON.stringify({model:'deepseek-flash', messages:[]})});
  assert.deepEqual(body, { model: 'deepseek-flash', messages: [], reasoning_effort: 'max', thinking: {type: 'enabled'} });
});

test('context telemetry ignores accumulated usage and private prompt data, then refreshes after compaction', async () => {
  const emitted = [];
  let snapshot = {sessionID:'my-session', estimatedTotal:5200, window:{measured:5000,limit:128000},
    compactionCount:0, prompt:{system:[{text:'not telemetry'}]}, cache:{session:{input:500000}}};
  const fake = {experimental:{session:{contextUsage:async request => {
    assert.equal(request.includeText, false);
    return snapshot;
  }}}};
  const reporter = createOpenCodeContextReporter(fake, 'my-session', 131072, (name,payload) => emitted.push([name,payload]));
  await reporter.sample(true);
  await reporter.sample(true);
  assert.equal(emitted.length, 1);
  assert.deepEqual(emitted[0], ['context_usage',{source:'estimated',used_tokens:5200,limit_tokens:128000,compactions:0}]);
  reporter.pending();
  assert.equal(emitted.at(-1)[1].used_tokens,null);
  snapshot = { ...snapshot, sessionID:'other-session', estimatedTotal:99 };
  await reporter.sample(true);
  assert.equal(emitted.at(-1)[1].source,'pending');
  snapshot = { ...snapshot, sessionID:'my-session', estimatedTotal:1700, compactionCount:1 };
  await reporter.sample(true);
  assert.deepEqual(emitted.at(-1)[1],{source:'estimated',used_tokens:1700,limit_tokens:128000,compactions:1});
  reporter.stop();
});

function mockStream(model, { text, call, usage = { prompt_tokens: 12, completion_tokens: 3 } }) {
  const base = { id: 'cmpl-test', object: 'chat.completion.chunk', created: 1, model };
  const output = call ? { role: 'assistant', tool_calls: [{ index: 0, id: 'call_1', type: 'function',
    function: { name: call.name, arguments: JSON.stringify(call.arguments) } }] } : { role: 'assistant', content: text };
  const chunks = [
    { ...base, choices: [{ index: 0, delta: output, finish_reason: null }] },
    { ...base, choices: [{ index: 0, delta: {}, finish_reason: call ? 'tool_calls' : 'stop' }], usage: {
      ...usage, total_tokens: usage.prompt_tokens + usage.completion_tokens,
    } },
  ];
  return new Response(chunks.map((c) => 'data: ' + JSON.stringify(c) + '\n\n').join('') + 'data: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } });
}

test('embedded OpenCode uses mocked LiteLLM, retains a second turn, rejects out-of-project read, does not replay', { timeout: 40_000, skip: Number(process.versions.node.split('.')[0]) < 24 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'station-opencode-'));
  const env = { ...process.env };
  try {
    const cwd = path.join(root, 'project');
    const sessionId = '0eb97f9a-76a7-4f7d-bb17-c3d5188bee2c';
    const notes = path.join(root, sessionId, 'notes');
    await mkdir(cwd, { recursive: true });
    await mkdir(notes, { recursive: true });
    const x = path.join(root, 'external.txt');
    await writeFile(x, 'SYNTHETIC-DO-NOT-LEAK');
    await symlink(x, path.join(cwd, 'external-link.txt'));
    await writeFile(path.join(cwd, 'code.txt'), 'allowed source');
    // Loading a repository OpenCode config or another provider must have no effect.
    await writeFile(path.join(cwd, 'opencode.json'), JSON.stringify({ model: 'wrong/wrong', permissions: [
      { action: '*', resource: '*', effect: 'allow' },
    ] }));
    const msg = { session_id: sessionId, run_id: 'one', task: 'Inspect code', cwd, notes_dir: notes, agent_reasoning: 'max', model_reasoning_profiles: { 'private/deepseek': 'deepseek-v4' },
      model_gateway: 'http://gateway.test', models: { main: { model: 'private/deepseek' } } };
    let marker;
    const store = {
      loadRunState: async () => marker,
      saveRunState: async (_session, value) => { marker = value; },
    };
    const seen = [], e = [];
    const transport = async (req) => {
      const b = await req.json();
      assert.equal(req.url, 'http://gateway.test/v1/chat/completions');
      assert.equal(b.model, 'private/deepseek');
      assert.equal(b.reasoning_effort, 'max');
      assert.deepEqual(b.thinking, {type:'enabled'});
      seen.push(b);
      const sent = JSON.stringify(b.messages);
      assert.doesNotMatch(sent, /SYNTHETIC-DO-NOT-LEAK/);
      const names = (b.tools ?? []).map(t => t.function.name);
      assert.ok(!names.some(n => ['shell', 'bash', 'webfetch', 'task', 'execute'].includes(n)), names.join(','));
      if (seen.length <= 2) {
        const prop = Object.keys(b.tools.find(t => t.function.name === 'read').function.parameters.properties)
          .find(p => /path/i.test(p));
        assert.ok(prop);
        return mockStream(b.model, { call: { name: 'read',
          arguments: { [prop]: seen.length === 1 ? 'code.txt' : 'external-link.txt' } } });
      }
      if (seen.length === 3) {
        assert.match(sent, /allowed source/);
        return mockStream(b.model, { text: 'First answer' });
      }
      if (seen.length === 4) {
        assert.match(sent, /First answer/);
        assert.ok(!names.includes('edit'), 'plan never exposes edits');
        return mockStream(b.model, { text: 'Second answer' });
      }
      return mockStream(b.model, { text: '## Objective\nTest the integration.\n\n## Work State\n### Completed\nTwo turns finished.\n\n## Next Move\nContinue the test.' });
    };
    const run = (m) => runOpenCode({ msg: m, store, abortSignal: new AbortController().signal,
      onEvent: (type, data) => e.push([type, data]), transport,
    });
    const first = await run(msg);
    assert.equal(first.finalText, 'First answer');
    assert.deepEqual(first.usage, { input_tokens: 36, output_tokens: 9 });
    assert.ok(e.some(([kind]) => kind === 'assistant_delta'));
    assert.ok(e.some(([kind,d]) => kind === 'context_usage' && d.source === 'estimated' && d.used_tokens > 0));
    assert.ok(e.some(([kind]) => kind === 'tool_result'));
    assert.equal((await run(msg)).finalText, 'First answer');
    assert.equal(seen.length, 3, 'completed retries only read the stored terminal result');
    assert.equal((await run({ ...msg, run_id: 'two', task: '/plan Continue' })).finalText, 'Second answer');
    assert.equal(seen.length, 4);
    const compact = await run({ ...msg, run_id: 'three', task: '/compact' });
    assert.match(compact.finalText, /已压缩/);
    assert.ok(e.some(([kind,d]) => kind === 'context_usage' && d.compactions === 1 && d.used_tokens > 0));
    assert.ok(seen.length >= 5);
    const afterCompact = seen.length;
    marker.openCode = { ...marker.openCode, phase: 'started' };
    await assert.rejects(run({ ...msg, run_id: 'three' }), /未再次执行/);
    assert.equal(seen.length, afterCompact);
    assert.equal(await readFile(x, 'utf8'), 'SYNTHETIC-DO-NOT-LEAK');
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key];
    Object.assign(process.env, env);
    await rm(root, { recursive: true, force: true });
  }
});

test('stopping an OpenCode turn aborts the outbound request without resubmitting', {
  timeout: 20_000, skip: Number(process.versions.node.split('.')[0]) < 24,
}, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'station-opencode-stop-'));
  const env = { ...process.env };
  const signal = new AbortController();
  const sessionId = '28a733a3-8b68-4699-8d86-46c5877efb24';
  const notes = path.join(root, sessionId, 'notes');
  const cwd = path.join(root, 'project');
  try {
    await mkdir(notes, { recursive: true });
    await mkdir(cwd);
    let sent = 0;
    let stopped = false;
    let snapshot;
    const task = runOpenCode({
      msg: { session_id: sessionId, run_id: 'stop-test', task: 'test cancellation', cwd, notes_dir: notes,
        model_gateway: 'https://gateway.test', models: { main: { model: 'deepseek-flash' } } },
      store: { loadRunState: async () => snapshot, saveRunState: async (_, s) => { snapshot = s; } },
      abortSignal: signal.signal,
      onEvent: () => {},
      transport: async request => {
        sent++;
        setTimeout(() => signal.abort(), 30);
        return new Promise((_, reject) => request.signal.addEventListener('abort', () => {
          stopped = true;
          reject(request.signal.reason);
        }, { once: true }));
      },
    });
    await assert.rejects(task);
    assert.equal(sent, 1);
    assert.equal(stopped, true);
    assert.equal(snapshot.openCode.phase, 'started');
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key];
    Object.assign(process.env, env);
    await rm(root, { recursive: true, force: true });
  }
});
