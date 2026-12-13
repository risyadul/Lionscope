/**
 * Privacy redaction and safe truncation helpers for RecordedSessionV1 (ADR 0006 §4).
 *
 * Ported from PR #141 (`report.ts` / `reportBuilder.ts` approach) and adapted for recorded
 * sessions: URLs are redacted to host + path template before truncation, DB labels are masked when
 * Storage read permission is off, and no logcat text, HTTP headers/bodies, or stack text leak.
 *
 * Strictly dependency-free (zero `zod` or Node imports).
 */
import { redactFreeText } from '../insights/network.ts';
import type { SpanKind } from '../wire.ts';
import { MAX_SESSION_LABEL_CHARS, MAX_SESSION_URL_TEMPLATE_CHARS } from './bounds.ts';

/** Mask inserted in place of `db` span labels when Storage read permission is disabled. */
export const DB_LABEL_HIDDEN = '[hidden: storage read disabled]' as const;

/** Placeholder replacing dynamic/identifying path segments (IDs, UUIDs, hashes, tokens, emails). */
export const URL_TEMPLATE_PLACEHOLDER = '{id}' as const;

const CONTROL_OR_FORMAT_GLOBAL = /[\p{Cc}\p{Cf}]/gu;
const HTTP_METHODS_PREFIX = /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS|TRACE|CONNECT)\s+(.+)$/;
const URL_SCHEME_PREFIX = /^[a-z][a-z0-9+.-]*:\/\//i;
const HOST_PREFIX = /^(?:\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+|localhost)(?::\d{1,5})?$/;
const EMBEDDED_HTTP_URL = /https?:\/\/[^\s"'<>]+/gi;

const DEFAULT_PORTS: Readonly<Record<string, string>> = {
  http: ':80',
  ws: ':80',
  https: ':443',
  wss: ':443',
};

const NUMERIC_SEGMENT = /^\d+$/;
const UUID_SEGMENT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX_ID_SEGMENT = /^(?:0x)?[0-9a-f]{12,}$/i;
const JWT_SEGMENT = /^eyJ[A-Za-z0-9_-]{5,}\.eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*$/;
const EMAIL_SEGMENT = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const OPAQUE_TOKEN_SEGMENT =
  /^(?=[A-Za-z0-9_-]{20,}$)(?=.*\d.*\d.*\d)(?=.*[A-Z_]|(?:\d.*){6,})[A-Za-z0-9_-]+$/;

/** Truncates `text` to at most `maxChars` UTF-16 code units without splitting surrogate pairs. */
export function safeTruncate(text: string, maxChars: number): string {
  if (maxChars <= 0) return '';
  if (text.length <= maxChars) return text;
  if (maxChars === 1) return text.slice(0, 1);
  let end = maxChars - 1;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return `${text.slice(0, Math.max(0, end))}…`;
}

/** Strips control/format characters, collapses whitespace, and truncates to `maxChars`. */
export function sanitizeSingleLine(text: string, maxChars: number, fallback = ''): string {
  const cleaned = text.replace(CONTROL_OR_FORMAT_GLOBAL, ' ').replace(/\s+/g, ' ').trim();
  const truncated = safeTruncate(cleaned, maxChars).trim();
  return truncated.length > 0 ? truncated : fallback;
}

function tryDecodeUriComponent(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function isDynamicPathSegment(segment: string): boolean {
  if (segment.length === 0) return false;
  const decoded = tryDecodeUriComponent(segment);
  for (const candidate of decoded === segment ? [segment] : [segment, decoded]) {
    if (
      NUMERIC_SEGMENT.test(candidate) ||
      UUID_SEGMENT.test(candidate) ||
      HEX_ID_SEGMENT.test(candidate) ||
      JWT_SEGMENT.test(candidate) ||
      EMAIL_SEGMENT.test(candidate) ||
      OPAQUE_TOKEN_SEGMENT.test(candidate)
    ) {
      return true;
    }
  }
  return false;
}

function templatePath(rawPath: string): string {
  if (rawPath === '' || rawPath === '/') return '/';
  return rawPath
    .split('/')
    .map((segment) => (isDynamicPathSegment(segment) ? URL_TEMPLATE_PLACEHOLDER : segment))
    .join('/');
}

function normalizeAuthority(rawAuthority: string, scheme: string): string {
  const at = rawAuthority.lastIndexOf('@');
  const withoutUserinfo = at === -1 ? rawAuthority : rawAuthority.slice(at + 1);
  const lower = withoutUserinfo.toLowerCase();
  const defaultPort = DEFAULT_PORTS[scheme];
  if (defaultPort && lower.endsWith(defaultPort)) {
    return lower.slice(0, -defaultPort.length);
  }
  return lower;
}

function stripAuthorityUserinfo(authorityCandidate: string): string {
  const at = authorityCandidate.lastIndexOf('@');
  return at === -1 ? authorityCandidate : authorityCandidate.slice(at + 1);
}

/**
 * Redacts a full URL to `host + path template` BEFORE truncating to `maxChars`.
 *
 * Strips scheme, `user:pass@` userinfo, `?query`, `#fragment`, and default `:80`/`:443` ports,
 * and replaces identifying path segments (numeric IDs, UUIDs, long hex hashes, JWTs, emails, and
 * long opaque tokens) with `{id}`. Redaction always runs on the full input before `safeTruncate` so
 * sensitive query strings, userinfo, or segments past the cut boundary never leak.
 */
export function redactUrlToTemplate(
  rawUrl: string,
  maxChars: number = MAX_SESSION_URL_TEMPLATE_CHARS,
): string {
  const cleaned = rawUrl.replace(CONTROL_OR_FORMAT_GLOBAL, '').trim();
  if (cleaned.length === 0) return '';

  // Strip #fragment then ?query BEFORE searching for '/' so slashes inside query/fragment
  // never affect authority/path splitting.
  const hash = cleaned.indexOf('#');
  const withoutHash = hash === -1 ? cleaned : cleaned.slice(0, hash);
  const question = withoutHash.indexOf('?');
  const base = question === -1 ? withoutHash : withoutHash.slice(0, question);
  if (base.length === 0) return '';

  let formatted: string;
  const schemeIdx = base.indexOf('://');
  if (schemeIdx !== -1) {
    const scheme = base.slice(0, schemeIdx).toLowerCase();
    const afterScheme = base.slice(schemeIdx + 3);
    const slash = afterScheme.indexOf('/');
    const rawAuthority = slash === -1 ? afterScheme : afterScheme.slice(0, slash);
    const rawPath = slash === -1 ? '/' : afterScheme.slice(slash);
    const host = normalizeAuthority(rawAuthority, scheme);
    formatted = `${host}${templatePath(rawPath)}`;
  } else if (base.startsWith('//')) {
    const afterSlashes = base.slice(2);
    const slash = afterSlashes.indexOf('/');
    const rawAuthority = slash === -1 ? afterSlashes : afterSlashes.slice(0, slash);
    const rawPath = slash === -1 ? '/' : afterSlashes.slice(slash);
    const host = normalizeAuthority(rawAuthority, '');
    formatted = `${host}${templatePath(rawPath)}`;
  } else if (base.startsWith('/')) {
    formatted = templatePath(base);
  } else {
    const slash = base.indexOf('/');
    const first = slash === -1 ? base : base.slice(0, slash);
    const maybeHost = stripAuthorityUserinfo(first);
    if (HOST_PREFIX.test(maybeHost)) {
      const host = normalizeAuthority(first, '');
      const rawPath = slash === -1 ? '/' : base.slice(slash);
      formatted = `${host}${templatePath(rawPath)}`;
    } else {
      formatted = redactFreeText(
        base
          .split('/')
          .map((segment) => (isDynamicPathSegment(segment) ? URL_TEMPLATE_PLACEHOLDER : segment))
          .join('/'),
      );
    }
  }

  return safeTruncate(formatted, maxChars);
}

/**
 * Redacts an `api` span name (`METHOD target`, full URL, or custom label) BEFORE truncation.
 * Preserves the HTTP verb when present and templates the URL/path portion.
 */
export function redactApiSpanName(name: string, maxChars: number = MAX_SESSION_LABEL_CHARS): string {
  const cleaned = name.replace(CONTROL_OR_FORMAT_GLOBAL, ' ').trim();
  if (cleaned.length === 0) return '';

  const match = HTTP_METHODS_PREFIX.exec(cleaned);
  if (match) {
    const method = match[1]!;
    const target = match[2]!.trim();
    const targetLooksLikeUrl =
      URL_SCHEME_PREFIX.test(target) ||
      target.startsWith('//') ||
      target.startsWith('/') ||
      (() => {
        const q = target.split(/[?#]/, 1)[0] ?? '';
        const slash = q.indexOf('/');
        const first = slash === -1 ? q : q.slice(0, slash);
        return HOST_PREFIX.test(stripAuthorityUserinfo(first));
      })();

    if (targetLooksLikeUrl) {
      const templated = redactUrlToTemplate(target, Number.MAX_SAFE_INTEGER);
      return safeTruncate(`${method} ${templated}`, maxChars);
    }
    return safeTruncate(`${method} ${redactFreeText(target)}`, maxChars);
  }

  if (URL_SCHEME_PREFIX.test(cleaned)) {
    return redactUrlToTemplate(cleaned, maxChars);
  }

  const withRedactedUrls = cleaned.replace(EMBEDDED_HTTP_URL, (url) =>
    redactUrlToTemplate(url, Number.MAX_SAFE_INTEGER),
  );
  return safeTruncate(redactFreeText(withRedactedUrls), maxChars);
}

/**
 * Masks a `db` span label when `storageReadAllowed` is false; otherwise redacts free-text
 * credentials and truncates safely.
 */
export function redactDbLabel(
  label: string,
  storageReadAllowed: boolean,
  maxChars: number = MAX_SESSION_LABEL_CHARS,
): { label: string; hidden: boolean } {
  if (!storageReadAllowed) {
    return { label: DB_LABEL_HIDDEN, hidden: true };
  }
  const cleaned = label.replace(CONTROL_OR_FORMAT_GLOBAL, ' ').replace(/\s+/g, ' ').trim();
  return {
    label: safeTruncate(redactFreeText(cleaned), maxChars),
    hidden: false,
  };
}

export interface RedactSpanNameOptions {
  storageReadAllowed: boolean;
  maxChars?: number;
}

/**
 * Applies kind-aware privacy redaction and masking to a span name BEFORE truncation:
 * - `db`: masked to `[hidden: storage read disabled]` (`labelHidden: true`) when Storage read is off.
 * - `api`: redacted via `redactApiSpanName` (host + path template, no query/fragment/userinfo).
 * - `image` and other spans: embedded URLs templated before `redactFreeText` and `safeTruncate`.
 */
export function redactSpanName(
  kind: SpanKind,
  name: string,
  options: RedactSpanNameOptions,
): { name: string; labelHidden?: true } {
  const maxChars = options.maxChars ?? MAX_SESSION_LABEL_CHARS;
  if (kind === 'db') {
    const db = redactDbLabel(name, options.storageReadAllowed, maxChars);
    return db.hidden ? { name: db.label, labelHidden: true } : { name: db.label };
  }
  if (kind === 'api') {
    return { name: redactApiSpanName(name, maxChars) };
  }
  const cleaned = name.replace(CONTROL_OR_FORMAT_GLOBAL, ' ').replace(/\s+/g, ' ').trim();
  const withRedactedUrls = cleaned.replace(EMBEDDED_HTTP_URL, (url) =>
    redactUrlToTemplate(url, Number.MAX_SAFE_INTEGER),
  );
  return { name: safeTruncate(redactFreeText(withRedactedUrls), maxChars) };
}
