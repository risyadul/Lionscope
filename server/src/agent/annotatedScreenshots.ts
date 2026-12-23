import { constants } from 'node:fs';
import { mkdtemp, open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { log } from '../log.ts';
import type { BaselineToken } from './diffBaselines.ts';
import { decodeScreenshot, scalePng } from './png.ts';
import { SCREENSHOT_SHORT_EDGE } from './display.ts';
import type { AgentContext, ScreenshotSize } from './tool.ts';
import { ToolError } from './tool.ts';

interface Annotation extends ScreenshotSize {
  rawPath: string;
  token: BaselineToken;
}
interface Tuning {
  annotateFeatures?: string | undefined;
  annotateThreshold?: number | undefined;
}

async function remove(dir: string) {
  await rm(dir, { recursive: true, force: true }).catch(() =>
    log.warn('Could not remove annotated screenshot'),
  );
}

/** A unique directory per capture prevents a replacement from retargeting an in-flight resolve. */
export class AnnotatedScreenshots {
  private readonly entries = new Map<string, Annotation>();
  private readonly pending = new Map<string, AbortController>();
  private readonly work = new Set<Promise<unknown>>();
  private closed = false;

  get(serial: string) {
    return this.entries.get(serial);
  }
  private track<T>(promise: Promise<T>) {
    this.work.add(promise);
    const done = () => this.work.delete(promise);
    void promise.then(done, done);
    return promise;
  }
  invalidate(serial?: string) {
    if (serial === undefined) {
      for (const key of new Set([...this.entries.keys(), ...this.pending.keys()])) this.invalidate(key);
      return;
    }
    this.pending.get(serial)?.abort();
    this.pending.delete(serial);
    const previous = this.entries.get(serial);
    this.entries.delete(serial);
    if (previous) this.track(remove(path.dirname(previous.rawPath)));
  }
  prune(devices: readonly { serial: string; state: string }[]) {
    for (const key of new Set([...this.entries.keys(), ...this.pending.keys()]))
      if (!devices.some((d) => d.serial === key && d.state === 'device')) this.invalidate(key);
  }
  async close() {
    this.closed = true;
    this.invalidate();
    await Promise.allSettled(this.work);
  }
  capture(ctx: AgentContext, token: BaselineToken, tuning: Tuning) {
    return this.track(this.run(ctx, token, tuning));
  }
  private async run(ctx: AgentContext, token: BaselineToken, tuning: Tuning) {
    const { serial } = token;
    const cli = ctx.androidCli;
    if (this.closed || !cli) throw new ToolError('Annotation unavailable');
    const controller = new AbortController();
    const signal = ctx.signal ? AbortSignal.any([controller.signal, ctx.signal]) : controller.signal;
    this.pending.set(serial, controller);
    let dir: string | undefined;
    try {
      dir = await mkdtemp(path.join(tmpdir(), 'lionscope-screen-'));
      const rawPath = path.join(dir, 'capture.png');
      signal.throwIfAborted();
      await cli.exec(
        [
          'screen',
          'capture',
          '--annotate',
          '--device',
          serial,
          '--output',
          rawPath,
          ...(tuning.annotateFeatures ? ['--features=' + tuning.annotateFeatures] : []),
          ...(tuning.annotateThreshold ? ['--threshold=' + tuning.annotateThreshold] : []),
        ],
        { timeoutMs: 20000, signal },
      );
      const file = await open(
        rawPath,
        constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
      );
      let bytes: Buffer;
      try {
        const stat = await file.stat();
        if (!stat.isFile() || stat.size > 64 * 1024 * 1024) throw new ToolError('Invalid capture size');
        await file.chmod(0o600);
        bytes = Buffer.alloc(stat.size);
        for (let offset = 0; offset < bytes.length;) {
          const { bytesRead } = await file.read(bytes, offset, bytes.length - offset);
          if (!bytesRead) throw new ToolError('Incomplete capture');
          offset += bytesRead;
        }
      } finally {
        await file.close();
      }
      signal.throwIfAborted();
      const decoded = decodeScreenshot(bytes);
      if (!decoded) throw new ToolError('Invalid annotated PNG');
      const device = { width: decoded.width, height: decoded.height };
      const scaled = scalePng(bytes, SCREENSHOT_SHORT_EDGE, decoded);
      if (!ctx.diffBaselines.isCurrent(token)) throw new ToolError('Stale capture');
      this.entries.set(serial, { rawPath, device, shot: scaled.size, token });
      dir = undefined;
      return { ...scaled, device, decoded };
    } catch {
      if (signal.aborted || !ctx.diffBaselines.isCurrent(token))
        throw new ToolError('Annotation cancelled or stale');
      log.warn('Android CLI annotation failed, using adb screenshot');
      return null;
    } finally {
      if (this.pending.get(serial) === controller) this.pending.delete(serial);
      if (dir) await remove(dir);
    }
  }
}
