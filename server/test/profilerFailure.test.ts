import { expect, it } from 'vitest';
import { command } from '../src/perfetto/androidTrace.ts';

it.each(['Downloading profiler pack', 'Fetching Android profiler', 'Android CLI failed: timed out'])(
  'explains %s without exposing host paths',
  async (diagnostic) => {
    const cli = {
      path: 'android',
      spawn: () => {
        throw new Error();
      },
      exec: async () => {
        throw new Error(diagnostic + ' /private/test/sdk');
      },
    };
    const session = {
      cli,
      serial: 'device',
      sessionId: 'test',
      packageName: 'com.example.app',
      keepSession: false,
    };
    for (const action of ['prepare', 'start'] as const) {
      const result = command(session, action, []);
      await expect(result).rejects.toThrow(/first-use profiler pack.*retry/);
      await expect(result).rejects.not.toThrow(/private/);
    }
  },
);
