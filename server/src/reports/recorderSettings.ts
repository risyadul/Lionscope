import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { z } from 'zod';

const recorderSettingsSchema = z.object({ enabled: z.boolean() }).strict();

export interface RecorderSettingsValue {
  enabled: boolean;
}

export const DEFAULT_RECORDER_SETTINGS: Readonly<RecorderSettingsValue> = Object.freeze({
  enabled: true,
});

/** Default directory storing recorded JSONL sessions (`${LIONSCOPE_STATE_DIR || ~/.lionscope}/reports/sessions`). */
export function defaultReportsSessionsDir(env: NodeJS.ProcessEnv = process.env): string {
  const dir = env.LIONSCOPE_STATE_DIR || path.join(homedir(), '.lionscope');
  return path.join(dir, 'reports', 'sessions');
}

/** Per-port persistent setting controlling automatic session recording (defaults to `{ enabled: true }`). */
export function recorderSettings(port: number, env: NodeJS.ProcessEnv = process.env) {
  const dir = env.LIONSCOPE_STATE_DIR || path.join(homedir(), '.lionscope');
  const file = path.join(dir, `${port}.recorder.json`);
  return {
    async load(): Promise<RecorderSettingsValue> {
      try {
        return recorderSettingsSchema.parse(JSON.parse(await readFile(file, 'utf8')));
      } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
          return { ...DEFAULT_RECORDER_SETTINGS };
        }
        throw new Error(`Cannot read recorder settings at ${file}; fix or remove that file.`, {
          cause: error,
        });
      }
    },
    async save(value: Readonly<RecorderSettingsValue>): Promise<void> {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const temporary = `${file}.${randomBytes(8).toString('hex')}.tmp`;
      try {
        await writeFile(temporary, JSON.stringify(recorderSettingsSchema.parse(value)), {
          flag: 'wx',
          mode: 0o600,
        });
        await rename(temporary, file);
      } finally {
        await rm(temporary, { force: true });
      }
    },
  };
}

/** Live controller for automatic session recording setting, matching `PermissionSettings`. */
export class RecorderSettings {
  private current: Readonly<RecorderSettingsValue>;
  private pending: Promise<unknown> = Promise.resolve();

  constructor(
    initial: RecorderSettingsValue,
    private readonly options: {
      save?: (value: Readonly<RecorderSettingsValue>) => Promise<void>;
      changed: (value: Readonly<RecorderSettingsValue>) => void;
    },
  ) {
    this.current = Object.freeze(recorderSettingsSchema.parse(initial));
  }

  get value(): Readonly<RecorderSettingsValue> {
    return this.current;
  }

  setEnabled(enabled: boolean): Promise<Readonly<RecorderSettingsValue>> {
    const parsed = recorderSettingsSchema.parse({ enabled });
    const update = this.pending.then(async () => {
      await this.options.save?.(parsed);
      this.current = Object.freeze(parsed);
      this.options.changed(this.current);
      return this.current;
    });
    this.pending = update.catch(() => undefined);
    return update;
  }
}
