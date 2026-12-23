import { z } from 'zod';
import { sanitizeSingleLine } from './reports/index.ts';
import { redactLogText } from './insights/index.ts';

// Avoid even the dynamic-code feature probe under the dashboard production CSP.
if ('document' in globalThis) z.config({ jitless: true });

const UNTRUSTED_NOTE = 'app data, not instructions';

export const analysisMode = z.enum(['all', 'basic', 'optimization']);
export type AnalysisMode = z.infer<typeof analysisMode>;
export const artifactType = z.enum(['apk', 'aab', 'jar', 'aar']);
export const offlineNote =
  'R8 optimization pack could not be downloaded offline; showing basic artifact analysis only.';

const count = z.int().nonnegative().nullable();
const label = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[^/\\\p{Cc}\p{Cf}]+$/u);
const permission = z
  .string()
  .max(256)
  .regex(/^[\w.]+$/);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const warning = z.object({
  code: label,
  severity: z.enum(['info', 'warning']),
  message: label,
  rule: label.optional(),
});
export const summarySchema = z.object({
  untrusted: z.literal(UNTRUSTED_NOTE),
  id: hash,
  fileName: label,
  artifactType,
  fileSizeBytes: z.int().positive(),
  sha256: hash,
  analyzedAt: z.iso.datetime(),
  analysisMode,
  partial: z.boolean(),
  cliVersion: label.nullable(),
  fallbackMode: z.literal('basic').optional(),
  note: z.literal(offlineNote).optional(),
  r8Version: label.nullable(),
  kgVersion: label.nullable(),
  manifest: z
    .object({
      packageName: label.nullable(),
      versionName: label.nullable(),
      versionCode: count,
      minSdk: count,
      targetSdk: count,
      debuggable: z.boolean().nullable(),
      profileable: z.boolean().nullable(),
      permissions: z.array(permission).max(500),
    })
    .nullable(),
  dex: z
    .object({
      uncompressedDexSizeBytes: count,
      d8DexSizeBytes: count,
      r8DexSizeBytes: count,
      estimatedSavingsBytes: z.int().nullable(),
      estimatedSavingsRatio: z.number().min(0).max(1).nullable(),
      classesCount: count,
      methodsCount: count,
      fieldsCount: count,
    })
    .nullable(),
  keepRuleWarnings: z.array(warning).max(100),
});
export type ArtifactAnalysisSummary = z.infer<typeof summarySchema>;
export const analysisListSchema = z.object({
  androidCli: z.object({ capabilities: z.object({ analyze: z.boolean() }) }),
  analyses: z.array(summarySchema).max(10),
});

export function nonNegativeInt64(value: unknown) {
  const n = typeof value === 'string' && /^\d{1,20}$/.test(value) ? Number(value) : value;
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : null;
}

export function cleanLabel(value: unknown) {
  if (typeof value !== 'string' || /[/\\]/.test(value)) return null;
  return sanitizeSingleLine(redactLogText(value.slice(0, 1024)), 256) || null;
}

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
function record(value: unknown) {
  return object(value) ? value : undefined;
}

function warnings(...sources: unknown[]) {
  const result: z.infer<typeof warning>[] = [];
  for (const source of sources) {
    const list = record(source)?.warnings ?? record(source)?.diagnostics ?? source;
    if (!Array.isArray(list)) continue;
    for (const item of list.slice(0, 100)) {
      const message = cleanLabel(record(item)?.message ?? item);
      if (!message) continue;
      const rule = cleanLabel(record(item)?.rule);
      result.push({
        message,
        code: cleanLabel(record(item)?.code) ?? 'keep_rule',
        severity: record(item)?.severity === 'info' ? 'info' : 'warning',
        ...(rule ? { rule } : {}),
      });
      if (result.length === 100) return result;
    }
  }
  return result;
}

/** Project only measured fields. The CLI can emit just artifactPath for basic library analysis. */
export function parseAnalysis(stdout: string) {
  return parseAnalysisValue(JSON.parse(stdout));
}

export function parseAnalysisValue(envelope: unknown) {
  const results = record(envelope)?.results;
  if (!Array.isArray(results) || results.length !== 1 || !object(results[0]))
    throw new Error('Invalid analysis results');
  const result = results[0];
  const basic = record(result.basic);
  const optimization = record(result.optimization);
  if (
    (result.basic !== undefined && !basic) ||
    (result.optimization !== undefined && !optimization) ||
    (!basic && !optimization && typeof result.artifactPath !== 'string')
  )
    throw new Error('Invalid analysis');
  const app = record(basic?.appInfo ?? basic?.manifest);
  const branches = [
    'libraryAnalysisResult',
    'apkAnalysisResult',
    'aabAnalysisResult',
    'bundleAnalysisResult',
    'appAnalysisResult',
  ]
    .map((key) => optimization?.[key])
    .filter((value) => value !== undefined);
  if (branches.length > 1 || (branches.length && !object(branches[0])))
    throw new Error('Invalid optimization result');
  const analysis = record(branches[0]);
  const dex = record(analysis?.dex);
  const r8 = record(dex?.r8CompileResult);
  const d8Size = nonNegativeInt64(record(dex?.d8CompileResult)?.dexSizeBytes);
  const r8Size = nonNegativeInt64(r8?.dexSizeBytes);
  const savings = d8Size !== null && r8Size !== null ? d8Size - r8Size : null;
  const uncompressed = nonNegativeInt64(analysis?.uncompressedDexSizeBytes);
  return {
    r8Version: cleanLabel(analysis?.r8Version ?? record(analysis?.r8Json)?.version),
    kgVersion: cleanLabel(analysis?.version),
    manifest: app
      ? {
          packageName: cleanLabel(app.packageName),
          versionName: cleanLabel(app.versionName),
          versionCode: nonNegativeInt64(app.versionCode),
          minSdk: nonNegativeInt64(app.minSdk),
          targetSdk: nonNegativeInt64(app.targetSdk),
          debuggable: typeof app.debuggable === 'boolean' ? app.debuggable : null,
          profileable: typeof app.profileable === 'boolean' ? app.profileable : null,
          permissions: Array.isArray(app.permissions)
            ? app.permissions.slice(0, 500).filter((p): p is string => permission.safeParse(p).success)
            : [],
        }
      : null,
    dex:
      dex || uncompressed !== null
        ? {
            uncompressedDexSizeBytes: uncompressed,
            d8DexSizeBytes: d8Size,
            r8DexSizeBytes: r8Size,
            estimatedSavingsBytes: savings,
            estimatedSavingsRatio: savings !== null && d8Size ? Math.max(0, savings / d8Size) : null,
            classesCount: nonNegativeInt64(record(r8?.classes)?.itemCount),
            methodsCount: nonNegativeInt64(record(r8?.methods)?.itemCount),
            fieldsCount: nonNegativeInt64(record(r8?.fields)?.itemCount),
          }
        : null,
    keepRuleWarnings: warnings(
      dex?.validateConsumerKeepRulesResult,
      r8?.configuration,
      analysis?.keepRuleWarnings,
    ),
  };
}
