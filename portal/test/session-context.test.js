import test from 'node:test';
import assert from 'node:assert/strict';
import { latestSessionContext, normalizeContext } from '../src/session-context.js';

test('retains only sane context counters and does not invent use from token totals', () => {
  assert.deepEqual(normalizeContext({ usage: {input_tokens:1000000}, messages:['private'] }), {
    source:'pending', used_tokens:null, limit_tokens:null,
  });
  assert.deepEqual(normalizeContext({source:'estimated', used_tokens:12000,limit_tokens:128000,compactions:2,text:'private'}),
    {source:'estimated',used_tokens:12000,limit_tokens:128000,compactions:2});
  assert.deepEqual(normalizeContext({source:'measured_prompt',used_tokens:-100,limit_tokens:0}),
    {source:'pending',used_tokens:null,limit_tokens:null});
});

test('queries only the latest durable context event in the authorized session', async () => {
  const db = {query:async (sql, params) => {
    assert.match(sql,/session_id = \$1 AND type = 'context_usage' ORDER BY seq DESC LIMIT 1/);
    assert.deepEqual(params,['authorized-session']);
    return {rows:[{seq:'7',payload:{source:'estimated',used_tokens:100,limit_tokens:2000,prompt:'not exposed'}}]};
  }};
  assert.deepEqual(await latestSessionContext(db,'authorized-session'),{
    seq:7,source:'estimated',used_tokens:100,limit_tokens:2000,
  });
  assert.equal(await latestSessionContext({query:async()=>({rows:[]})},'authorized-session'),null);
});
