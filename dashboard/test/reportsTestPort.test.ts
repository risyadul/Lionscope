import { describe, expect, it } from 'vitest';
import { DEFAULT_UI_TEST_PORT, resolveUiTestPort } from '../browser/testPort.ts';

describe('UI browser test port configuration', () => {
  it('defaults to 4178 when LIONSCOPE_UI_TEST_PORT is unset or empty', () => {
    expect(DEFAULT_UI_TEST_PORT).toBe(4178);
    expect(resolveUiTestPort({})).toBe(4178);
    expect(resolveUiTestPort({ LIONSCOPE_UI_TEST_PORT: '' })).toBe(4178);
    expect(resolveUiTestPort({ LIONSCOPE_UI_TEST_PORT: '   ' })).toBe(4178);
  });

  it('uses a valid unprivileged LIONSCOPE_UI_TEST_PORT override for parallel worktrees', () => {
    expect(resolveUiTestPort({ LIONSCOPE_UI_TEST_PORT: '4188' })).toBe(4188);
    expect(resolveUiTestPort({ LIONSCOPE_UI_TEST_PORT: ' 49152 ' })).toBe(49152);
  });

  it('rejects non-numeric, privileged, or out-of-range ports', () => {
    for (const bad of ['abc', '80', '1023', '65536', '-1', '4178.5']) {
      expect(() => resolveUiTestPort({ LIONSCOPE_UI_TEST_PORT: bad })).toThrow(/LIONSCOPE_UI_TEST_PORT/);
    }
  });
});
