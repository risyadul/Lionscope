import {
  analysisListSchema,
  cleanLabel,
  parseAnalysisValue,
  summarySchema,
  type ArtifactAnalysisSummary,
} from '@lionscope/protocol/artifact-analysis';

const endpoint = '/api/analyze';
const headers = { 'X-Lionscope-Analyze': '1' };
export type Mode = 'all' | 'basic';
export type Report = Pick<
  ArtifactAnalysisSummary,
  'id' | 'fileName' | 'dex' | 'manifest' | 'keepRuleWarnings' | 'partial' | 'r8Version'
> & {
  fileSizeBytes: number | null;
  analysisMode?: ArtifactAnalysisSummary['analysisMode'];
  analyzedAt?: string;
  imported?: boolean;
};

export async function recent(signal: AbortSignal) {
  const response = await fetch(endpoint, { signal });
  if (!response.ok) throw new Error();
  return analysisListSchema.parse(await response.json());
}

export class MissingCli extends Error {}

function result(status: number, data: unknown) {
  if (status === 503) throw new MissingCli('Android CLI analysis is unavailable.');
  if (status !== 200) {
    const message =
      data && typeof data === 'object' && 'error' in data && typeof data.error === 'string'
        ? data.error
        : null;
    throw new Error(message || 'Could not analyze this file. Check the file and try again.');
  }
  const parsed = summarySchema.safeParse(data);
  if (!parsed.success) throw new Error('Invalid analysis response.');
  return parsed.data;
}

export async function analyze(
  source: File | string,
  analysis: Mode,
  signal: AbortSignal,
  progress: (percent: number) => void,
) {
  if (typeof source === 'string') {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ artifactPath: source, analysis }),
      signal,
    });
    return result(response.status, await response.json().catch(() => null));
  }
  if (!/\.(apk|aab|aar|jar)$/i.test(source.name)) throw new Error('Choose an APK, AAB, AAR or JAR file.');
  if (!source.size || source.size > 512 * 1024 * 1024)
    throw new Error('Choose a nonempty file up to 512 MiB.');
  // Send the File directly so the browser streams the bytes and reports upload progress.
  return new Promise<ArtifactAnalysisSummary>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', endpoint + '/upload?' + new URLSearchParams({ filename: source.name, analysis }));
    xhr.setRequestHeader('X-Lionscope-Analyze', '1');
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.responseType = 'json';
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable && e.total) progress(Math.floor((100 * e.loaded) / e.total));
    };
    xhr.upload.onload = () => progress(100);
    xhr.onload = () => {
      try {
        resolve(result(xhr.status, xhr.response));
      } catch (error) {
        reject(error);
      }
    };
    xhr.onerror = () => reject(new Error('Upload failed. Check the connection and try again.'));
    xhr.onabort = () => reject(new Error('Upload cancelled.'));
    signal.addEventListener('abort', () => xhr.abort(), { once: true });
    xhr.send(source);
  });
}

const measurements = summarySchema.pick({
  dex: true,
  manifest: true,
  keepRuleWarnings: true,
  r8Version: true,
  kgVersion: true,
});
export async function importAnalysis(file: File): Promise<Report> {
  if (file.size > 32 * 1024 * 1024) throw new Error('Choose an analysis JSON file up to 32 MiB.');
  try {
    const data: unknown = JSON.parse(await file.text());
    const summary = summarySchema.safeParse(data);
    const report = summary.success
      ? summary.data
      : {
          ...measurements.parse(parseAnalysisValue(data)),
          fileName: cleanLabel(file.name) ?? 'Imported JSON',
          fileSizeBytes: null,
          partial: false,
        };
    return { ...report, id: crypto.randomUUID(), imported: true };
  } catch {
    throw new Error('Invalid analysis JSON. Choose a Lionscope summary or a single Android CLI analysis.');
  }
}
