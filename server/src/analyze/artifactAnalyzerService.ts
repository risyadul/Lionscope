import path from 'node:path';
import type { Readable } from 'node:stream';
import { z } from 'zod';
import {
  MAX_ARTIFACT_BYTES,
  stageArtifactSnapshot,
  stageArtifactStream,
  type StagedArtifact,
} from '../agent/stageArtifact.ts';
import { ToolError, UNTRUSTED_NOTE } from '../agent/tool.ts';
import type { AndroidCliService } from '../androidCli/capabilities.ts';
import { AnalysisCache, analysisId } from './cache.ts';
import {
  analysisMode,
  artifactType,
  cleanLabel,
  offlineNote,
  parseAnalysis,
  summarySchema,
  type AnalysisMode,
} from './parser.ts';

const allowedExtensions = artifactType.options.map((type) => '.' + type);
export const pathInput = z.strictObject({
  artifactPath: z
    .string()
    .max(4096)
    .refine(
      (value) =>
        path.isAbsolute(value) &&
        allowedExtensions.includes(path.extname(value).toLowerCase()) &&
        !/\p{Cc}/u.test(value),
      'Expected an absolute APK, AAB, JAR or AAR path',
    ),
  analysis: analysisMode.default('all'),
});

export const hint = 'Install or upgrade Android CLI with analyze support and refresh its status.';
export class AnalyzeUnavailable extends ToolError {
  constructor() {
    super('android_cli_unavailable: ' + hint);
  }
}

export class ArtifactAnalyzerService {
  constructor(
    private readonly cli: Pick<AndroidCliService, 'getStatus' | 'exec'>,
    private readonly cache = new AnalysisCache(),
  ) {}

  async list() {
    const analyze = this.cli.getStatus().capabilities.analyze === true;
    return { androidCli: { capabilities: { analyze } }, analyses: await this.cache.recent() };
  }

  analyzePath(artifactPath: string, mode: AnalysisMode = 'all', signal?: AbortSignal) {
    return this.run(
      path.basename(artifactPath),
      mode,
      () =>
        stageArtifactSnapshot(artifactPath, {
          allowedExtensions,
          maxBytes: MAX_ARTIFACT_BYTES,
          computeSha256: true,
          signal,
        }),
      signal,
    );
  }

  analyzeUpload(stream: Readable, fileName: string, mode: AnalysisMode, signal?: AbortSignal) {
    const extension = path.extname(fileName).toLowerCase();
    if (!allowedExtensions.includes(extension) || fileName.length > 255 || /[/\\\p{Cc}]/u.test(fileName))
      throw new ToolError('Invalid artifact filename');
    return this.run(
      fileName,
      mode,
      () =>
        stageArtifactStream(stream, { extension, maxBytes: MAX_ARTIFACT_BYTES, computeSha256: true, signal }),
      signal,
    );
  }

  private async run(
    name: string,
    mode: AnalysisMode,
    stage: () => Promise<StagedArtifact>,
    signal?: AbortSignal,
  ) {
    const status = this.cli.getStatus();
    if (status.capabilities.analyze !== true) throw new AnalyzeUnavailable();
    let staged: StagedArtifact | undefined;
    try {
      staged = await stage();
      const { sha256, sizeBytes, snapshotPath } = staged;
      if (!sha256 || !sizeBytes) throw new ToolError('Empty artifact');
      const cliVersion = cleanLabel(status.version);
      const id = analysisId(sha256, mode, cliVersion);
      const type = artifactType.parse(path.extname(name).toLowerCase().slice(1));
      const fileName = cleanLabel(name) ?? 'artifact.' + type;
      const hit = (await this.cache.recent()).find(
        (item) => item.id === id && !item.partial && item.artifactType === type,
      );
      signal?.throwIfAborted();
      if (hit) return { ...hit, fileName };
      const exec = (category?: AnalysisMode) =>
        this.cli.exec(
          ['analyze', ...(category ? ['--analysis=' + category] : []), '--format=json', snapshotPath],
          {
            timeoutMs: 120_000,
            maxBufferBytes: 32 * 1024 * 1024,
            signal,
            redactValues: [snapshotPath],
          },
        );
      let output;
      let partial = false;
      try {
        output = await exec(mode).catch((error) => {
          // CLI 1.1.16919734 accepts all categories only by omitting the flag.
          if (
            mode === 'all' &&
            !signal?.aborted &&
            error instanceof Error &&
            /Unsupported analysis category 'all'/i.test(error.message)
          )
            return exec();
          throw error;
        });
      } catch (error) {
        if (
          mode !== 'all' ||
          signal?.aborted ||
          !(error instanceof Error) ||
          !/optimization pack|download|network|connect/i.test(error.message)
        )
          throw error;
        output = await exec('basic');
        partial = true;
      }
      signal?.throwIfAborted();
      const summary = summarySchema.parse({
        id,
        fileName,
        artifactType: type,
        fileSizeBytes: sizeBytes,
        sha256,
        analysisMode: mode,
        cliVersion,
        analyzedAt: new Date().toISOString(),
        untrusted: UNTRUSTED_NOTE,
        partial,
        ...(partial ? { fallbackMode: 'basic', note: offlineNote } : {}),
        ...parseAnalysis(output.stdout),
      });
      await this.cache.save(summary);
      return summary;
    } catch (error) {
      if (error instanceof ToolError) throw error;
      throw new ToolError(signal?.aborted ? 'Artifact analysis cancelled' : 'Could not analyze artifact');
    } finally {
      await staged?.cleanup();
    }
  }
}
