import { describe, expect, it } from 'vitest';
import { newestSessionContext, readSessionContext } from './sessionContext';

describe('session context snapshot', () => {
  it('rejects unsequenced or nonnumeric data and never substitutes billing usage', () => {
    expect(readSessionContext({source:'estimated',used_tokens:500,limit_tokens:1000})).toBeNull();
    expect(readSessionContext({seq:1,source:'estimated',used_tokens:'500',limit_tokens:-1,usage:700})).toEqual({
      seq:1,source:'pending',used_tokens:null,limit_tokens:null,
    });
  });
  it('replaces prior use after compaction, ignores reconnect replay and permits a lower next value', () => {
    const before = newestSessionContext(null, {seq:9,source:'estimated',used_tokens:900,limit_tokens:1000});
    const pending = newestSessionContext(before,{seq:10,source:'pending',used_tokens:null,limit_tokens:1000});
    expect(pending?.used_tokens).toBeNull();
    expect(newestSessionContext(pending,before)).toBe(pending);
    expect(newestSessionContext(pending,{seq:11,source:'estimated',used_tokens:240,limit_tokens:1000,compactions:1}))
      .toEqual({seq:11,source:'estimated',used_tokens:240,limit_tokens:1000,compactions:1});
  });
});
