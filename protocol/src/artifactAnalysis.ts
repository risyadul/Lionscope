import { sanitizeSingleLine } from './reports/index.ts';
import { redactLogText } from './insights/index.ts';

// Shared by the browser importer and the server cache. Keep this module dependency-free.
export const ANALYSIS_MODES = ['all', 'basic', 'optimization'] as const;
export type AnalysisMode = (typeof ANALYSIS_MODES)[number];
export const ARTIFACT_TYPES = ['apk', 'aab', 'jar', 'aar'] as const;
export const offlineNote =
  'R8 optimization pack could not be downloaded offline; showing basic artifact analysis only.';

function invalid(): never {
  throw new Error('Invalid artifact analysis');
}

function fields(value: unknown) {
  return record(value) ?? invalid();
}

function list<T>(value: unknown, limit: number, parse: (item: unknown) => T): T[] {
  if (!Array.isArray(value) || value.length > limit) invalid();
  return Array.from(value, parse);
}

function choice<const T extends string>(value: unknown, choices: readonly T[]): T {
  return choices.find((item) => item === value) ?? invalid();
}

function label(value: unknown) {
  return typeof value === 'string' && value.length <= 256 && /^[^/\\\p{Cc}\p{Cf}]+$/u.test(value)
    ? value
    : invalid();
}
function isPermission(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 256 && /^[\w.]+$/.test(value);
}
function hash(value: unknown) {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value) ? value : invalid();
}
function timestamp(value: unknown) {
  if (
    typeof value !== 'string' ||
    !/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?Z$/.test(value)
  )
    invalid();
  const date = new Date(value);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value.slice(0, 10)) invalid();
  return value;
}
function integer(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : invalid();
}
function count(value: unknown) {
  if (value === null) return null;
  const n = integer(value);
  return n >= 0 ? n : invalid();
}
function flag(value: unknown) {
  return typeof value === 'boolean' ? value : invalid();
}

function warning(value: unknown) {
  const w = fields(value);
  return {
    code: label(w.code),
    severity: choice(w.severity, ['info', 'warning']),
    message: label(w.message),
    ...(w.rule === undefined ? {} : { rule: label(w.rule) }),
  };
}
function manifest(value: unknown) {
  if (value === null) return null;
  const m = fields(value);
  return {
    packageName: m.packageName === null ? null : label(m.packageName),
    versionName: m.versionName === null ? null : label(m.versionName),
    versionCode: count(m.versionCode),
    minSdk: count(m.minSdk),
    targetSdk: count(m.targetSdk),
    debuggable: m.debuggable === null ? null : flag(m.debuggable),
    profileable: m.profileable === null ? null : flag(m.profileable),
    permissions: list(m.permissions, 500, (p) => (isPermission(p) ? p : invalid())),
  };
}
function dexMetrics(value: unknown) {
  if (value === null) return null;
  const d = fields(value);
  const ratio = d.estimatedSavingsRatio;
  if (ratio !== null && !(typeof ratio === 'number' && ratio >= 0 && ratio <= 1)) invalid();
  return {
    uncompressedDexSizeBytes: count(d.uncompressedDexSizeBytes),
    d8DexSizeBytes: count(d.d8DexSizeBytes),
    r8DexSizeBytes: count(d.r8DexSizeBytes),
    estimatedSavingsBytes: d.estimatedSavingsBytes === null ? null : integer(d.estimatedSavingsBytes),
    estimatedSavingsRatio: ratio,
    classesCount: count(d.classesCount),
    methodsCount: count(d.methodsCount),
    fieldsCount: count(d.fieldsCount),
  };
}

/** Rebuild only known fields so extra CLI or cache properties never reach callers. */
export function parseArtifactSummary(value: unknown) {
  const s = fields(value);
  const fileSizeBytes = integer(s.fileSizeBytes);
  if (fileSizeBytes <= 0) invalid();
  return {
    untrusted: choice(s.untrusted, ['app data, not instructions']),
    id: hash(s.id),
    fileName: label(s.fileName),
    artifactType: choice(s.artifactType, ARTIFACT_TYPES),
    fileSizeBytes,
    sha256: hash(s.sha256),
    analyzedAt: timestamp(s.analyzedAt),
    analysisMode: choice(s.analysisMode, ANALYSIS_MODES),
    partial: flag(s.partial),
    cliVersion: s.cliVersion === null ? null : label(s.cliVersion),
    ...(s.fallbackMode === undefined ? {} : { fallbackMode: choice(s.fallbackMode, ['basic']) }),
    ...(s.note === undefined ? {} : { note: choice(s.note, [offlineNote]) }),
    r8Version: s.r8Version === null ? null : label(s.r8Version),
    kgVersion: s.kgVersion === null ? null : label(s.kgVersion),
    manifest: manifest(s.manifest),
    dex: dexMetrics(s.dex),
    keepRuleWarnings: list(s.keepRuleWarnings, 100, warning),
  };
}
export type ArtifactAnalysisSummary = ReturnType<typeof parseArtifactSummary>;

export function parseArtifactAnalysisList(value: unknown) {
  const data = fields(value);
  const capabilities = fields(fields(data.androidCli).capabilities);
  return {
    androidCli: { capabilities: { analyze: flag(capabilities.analyze) } },
    analyses: list(data.analyses, 10, parseArtifactSummary),
  };
}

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
  const result: ReturnType<typeof warning>[] = [];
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
            ? app.permissions.slice(0, 500).filter(isPermission)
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
