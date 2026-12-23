import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import type { AndroidCliStatusView } from '@lionscope/protocol';

export interface DiscoveryOptions {
  flag?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  home?: string;
}

interface Candidate {
  path: string;
  source: 'flag' | 'env' | 'path' | 'local_bin';
}

export function resolveAndroidCliCandidates(options: DiscoveryOptions = {}): Candidate[] {
  const env = options.env ?? process.env;
  const override = options.flag?.trim() || env.LIONSCOPE_ANDROID_CLI?.trim();
  if (override) return [{ path: path.resolve(override), source: options.flag?.trim() ? 'flag' : 'env' }];
  const binary = (options.platform ?? process.platform) === 'win32' ? 'android.exe' : 'android';
  const candidates: Candidate[] = [];
  for (const dir of (env.PATH ?? '').split(path.delimiter)) {
    if (dir) candidates.push({ path: path.resolve(dir, binary), source: 'path' });
  }
  candidates.push({
    path: path.join(options.home ?? homedir(), '.local', 'bin', binary),
    source: 'local_bin',
  });
  return candidates;
}

export interface Resolution {
  source: AndroidCliStatusView['source'];
  path: string | null;
  stamp: string | null;
}

export async function resolveAndroidCli(options: DiscoveryOptions = {}): Promise<Resolution> {
  for (const candidate of resolveAndroidCliCandidates(options)) {
    const file = candidate.path;
    try {
      const info = await stat(file);
      if (info.isFile() && ((options.platform ?? process.platform) !== 'win32' || /\.exe$/i.test(file))) {
        await access(file, constants.X_OK);
        return { ...candidate, stamp: JSON.stringify([file, info.size, info.mtimeMs]) };
      }
    } catch {
      // A missing or inaccessible PATH candidate is normal.
    }
    if (candidate.source === 'env' || candidate.source === 'flag')
      return { source: candidate.source === 'env' ? 'env_invalid' : 'flag', path: file, stamp: null };
  }
  return { source: 'none', path: null, stamp: null };
}
