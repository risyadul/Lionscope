/**
 * Re-applies R1 telemetry privacy redaction to validated imported `RecordedSessionV1` payloads before
 * persisting them to disk, ensuring detail/export routes never re-serve unredacted query strings,
 * userinfo, identifying URL path segments, orphan label entries, or raw SQL under `storageRead: false`.
 */
import {
  DB_LABEL_HIDDEN,
  MAX_DETAIL_LABELS,
  MAX_DETAIL_LIBRARIES,
  MAX_SESSION_LABEL_CHARS,
  MAX_SESSION_SCREEN_KEY_CHARS,
  redactSpanName,
  resolveLatestDetails,
  sanitizeSingleLine,
  type RecordedCompactSpan,
  type RecordedDetailRecord,
  type RecordedMethodStatRow,
  type RecordedMethodStats,
  type RecordedSessionV1,
  type RecordedVisitRecord,
} from '@lionscope/protocol/reports';
import {
  LABEL_OVERFLOW_PLACEHOLDER,
  LIBRARY_OVERFLOW_PLACEHOLDER,
  createTableInterner,
  fitDetailToBudget,
} from './detailBuilder.ts';
import { redactHeaderFreeText } from './headerMetadata.ts';
import { redactLibraryLabel } from './recordBuilders.ts';

function redactScreenKeyForImport(rawKey: string, storageReadAllowed: boolean): string {
  const firstColon = rawKey.indexOf(':');
  const secondColon = firstColon === -1 ? -1 : rawKey.indexOf(':', firstColon + 1);
  if (firstColon !== -1 && secondColon !== -1) {
    const kind = rawKey.slice(0, firstColon);
    const rawClass = rawKey.slice(firstColon + 1, secondColon);
    const rawName = rawKey.slice(secondColon + 1);
    const redactedClass =
      redactSpanName('custom', rawClass, {
        storageReadAllowed,
        maxChars: MAX_SESSION_LABEL_CHARS,
      }).name || 'unknown';
    const redactedName =
      redactSpanName('custom', rawName, {
        storageReadAllowed,
        maxChars: MAX_SESSION_LABEL_CHARS,
      }).name || 'unknown';
    return sanitizeSingleLine(
      `${kind}:${redactedClass}:${redactedName}`,
      MAX_SESSION_SCREEN_KEY_CHARS,
      'other:unknown:unknown',
    );
  }

  const redactedWhole = redactSpanName('custom', rawKey, {
    storageReadAllowed,
    maxChars: MAX_SESSION_SCREEN_KEY_CHARS,
  }).name;
  return sanitizeSingleLine(redactedWhole, MAX_SESSION_SCREEN_KEY_CHARS, 'other:unknown:unknown');
}

function redactLibraryForImport(rawLib: string, storageReadAllowed: boolean): string {
  const urlRedacted = redactSpanName('custom', rawLib, {
    storageReadAllowed,
    maxChars: MAX_SESSION_LABEL_CHARS,
  }).name;
  return redactLibraryLabel(urlRedacted, storageReadAllowed);
}

function redactVisitForImport(visit: RecordedVisitRecord, storageReadAllowed: boolean): RecordedVisitRecord {
  const redactedLabel = sanitizeSingleLine(
    redactSpanName('custom', visit.label, {
      storageReadAllowed,
      maxChars: MAX_SESSION_LABEL_CHARS,
    }).name,
    MAX_SESSION_LABEL_CHARS,
    'unknown',
  );
  return {
    ...visit,
    screenKey: redactScreenKeyForImport(visit.screenKey, storageReadAllowed),
    label: redactedLabel,
  };
}

function redactMethodStatsForImport(
  methodStats: RecordedMethodStats | null,
  sourceLabels: readonly string[],
  sourceLibraries: readonly string[],
  storageReadAllowed: boolean,
  internLabel: (raw: string) => number,
  internLibrary: (raw: string) => number,
): RecordedMethodStats | null {
  if (methodStats === null) return null;

  const rows: RecordedMethodStatRow[] = methodStats.rows.map((row) => {
    const libIdx = internLibrary(
      redactLibraryForImport(sourceLibraries[row.libIdx] ?? '', storageReadAllowed),
    );
    let methodIdx: number | undefined;
    if (row.methodIdx !== undefined) {
      const redactedMethod = redactSpanName('method', sourceLabels[row.methodIdx] ?? '', {
        storageReadAllowed,
        maxChars: MAX_SESSION_LABEL_CHARS,
      }).name;
      methodIdx = internLabel(sanitizeSingleLine(redactedMethod, MAX_SESSION_LABEL_CHARS, ''));
    }
    return {
      libIdx,
      ...(methodIdx !== undefined ? { methodIdx } : {}),
      count: row.count,
      totalMs: row.totalMs,
      maxMs: row.maxMs,
    };
  });

  return {
    ...methodStats,
    rows,
  };
}

function redactDetailForImport(
  detail: RecordedDetailRecord,
  storageReadAllowed: boolean,
): RecordedDetailRecord {
  const labels: string[] = [];
  const libraries: string[] = [];
  const internLabel = createTableInterner(labels, MAX_DETAIL_LABELS, LABEL_OVERFLOW_PLACEHOLDER);
  const internLibrary = createTableInterner(libraries, MAX_DETAIL_LIBRARIES, LIBRARY_OVERFLOW_PLACEHOLDER);

  if (!storageReadAllowed && detail.spans.some((span) => span.kind === 'db')) {
    internLabel(DB_LABEL_HIDDEN);
  }

  const spans: RecordedCompactSpan[] = detail.spans.map((span) => {
    const rawLabel = detail.labels[span.nameIdx] ?? '';
    const rawLib = detail.libraries[span.libIdx] ?? '';
    const hideDb = span.kind === 'db' && (span.labelHidden === true || !storageReadAllowed);

    let nameIdx: number;
    let labelHidden: true | undefined;
    if (hideDb) {
      nameIdx = internLabel(DB_LABEL_HIDDEN);
      labelHidden = true;
    } else {
      const redacted = redactSpanName(span.kind, rawLabel, {
        storageReadAllowed,
        maxChars: MAX_SESSION_LABEL_CHARS,
      });
      const safeLabel = sanitizeSingleLine(redacted.name, MAX_SESSION_LABEL_CHARS, '');
      nameIdx = internLabel(safeLabel);
      if (span.kind === 'db' && redacted.labelHidden === true) {
        labelHidden = true;
      }
    }

    const libIdx = internLibrary(redactLibraryForImport(rawLib, storageReadAllowed));
    const baseSpan: RecordedCompactSpan = {
      id: span.id,
      parent: span.parent,
      kind: span.kind,
      nameIdx,
      ...(labelHidden !== undefined ? { labelHidden } : {}),
      libIdx,
      thread: span.thread,
      startOffsetMs: span.startOffsetMs,
      durationMs: span.durationMs,
      selfMs: span.selfMs,
      attribution: span.attribution,
      confidence: span.confidence,
      ...(span.carriedOver !== undefined ? { carriedOver: span.carriedOver } : {}),
      ...(span.async !== undefined ? { async: span.async } : {}),
    };
    return baseSpan;
  });

  const methodStats = redactMethodStatsForImport(
    detail.methodStats,
    detail.labels,
    detail.libraries,
    storageReadAllowed,
    internLabel,
    internLibrary,
  );

  const rebuilt: RecordedDetailRecord = {
    type: 'detail',
    visitId: detail.visitId,
    screenKey: redactScreenKeyForImport(detail.screenKey, storageReadAllowed),
    slot: detail.slot,
    labels,
    libraries,
    spans,
    spansTruncated: detail.spansTruncated,
    methodStats,
    ...(detail.noStepsReason !== undefined ? { noStepsReason: detail.noStepsReason } : {}),
  };
  return fitDetailToBudget(rebuilt, 0, 0).detail;
}

/**
 * Re-applies R1 write-time privacy redaction across an entire validated `RecordedSessionV1`:
 * header free text (title, app version name, SDK version, device model) as the recorder writes it,
 * URL host/path `{id}` templating (stripping query/fragment/userinfo), DB/SQL masking according to
 * `header.privacy.storageRead`, consistent `screenKey` redaction across all record arrays, and
 * rebuilding fresh `labels`/`libraries` tables so unreferenced entries cannot smuggle secrets.
 */
export function redactRecordedSession(session: RecordedSessionV1): RecordedSessionV1 {
  const storageReadAllowed = session.header.privacy.storageRead;
  const visits = session.visits.map((visit) => redactVisitForImport(visit, storageReadAllowed));

  return {
    header: redactHeaderFreeText(session.header),
    visits,
    startups: session.startups,
    buckets: session.buckets.map((bucket) => ({
      ...bucket,
      screen: bucket.screen !== null ? redactScreenKeyForImport(bucket.screen, storageReadAllowed) : null,
    })),
    details: resolveLatestDetails(
      session.details.map((detail) => redactDetailForImport(detail, storageReadAllowed)),
      visits,
    ),
    crashes: session.crashes.map((crash) => ({
      ...crash,
      screen: crash.screen !== null ? redactScreenKeyForImport(crash.screen, storageReadAllowed) : null,
    })),
    anrs: session.anrs.map((anr) => ({
      ...anr,
      screen: anr.screen !== null ? redactScreenKeyForImport(anr.screen, storageReadAllowed) : null,
    })),
    truncations: session.truncations.map((truncation) => ({
      ...truncation,
      ...(truncation.screenKey !== undefined
        ? { screenKey: redactScreenKeyForImport(truncation.screenKey, storageReadAllowed) }
        : {}),
    })),
  };
}
