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

/**
 * Mask inserted in place of `db` span labels (`labelHidden: true`) and any non-`db` span label
 * matching `looksLikeRawSql` (without `labelHidden`) when Storage read permission is disabled.
 */
export const DB_LABEL_HIDDEN = '[hidden: storage read disabled]' as const;

/** Placeholder replacing dynamic/identifying path segments (IDs, UUIDs, hashes, tokens, emails). */
export const URL_TEMPLATE_PLACEHOLDER = '{id}' as const;

const CONTROL_OR_FORMAT_GLOBAL = /[\p{Cc}\p{Cf}]/gu;
const HTTP_METHODS_PREFIX = /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS|TRACE|CONNECT)\s+(.+)$/;
const URL_SCHEME_PREFIX = /^[a-z][a-z0-9+.-]*:\/\//i;
const HOST_PREFIX = /^(?:\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+|localhost)(?::\d{1,5})?$/;
const SINGLE_LABEL_HOST = /^[A-Za-z0-9-]+(?::\d{1,5})?$/;
const QUERY_PRESENT_TOKEN = /^[^\s?#]+\?[^\s]+$/;
const ASCII_LETTER = /[A-Za-z]/;
const WHITESPACE_TOKEN = /\S+/g;
const LEADING_WRAPPER = /^[([<"']+/;
const TRAILING_WRAPPER = /[)\]>"',;]+$/;

const SQL_PATTERNS: readonly RegExp[] = [
  /\bSELECT\s+(?:DISTINCT\s+|ALL\s+)?(?:[*]|[A-Za-z0-9_"`[(])[^;]{0,200}\s+FROM\s+[A-Za-z_"`[]/i,
  /\bINSERT\s+(?:OR\s+(?:ABORT|FAIL|IGNORE|REPLACE|ROLLBACK)\s+)?INTO\b/i,
  /\bREPLACE\s+INTO\b/i,
  /\bUPDATE\s+(?:OR\s+(?:ABORT|FAIL|IGNORE|REPLACE|ROLLBACK)\s+)?["`[\w.]+\s+SET\b/i,
  /\bDELETE\s+FROM\b/i,
  /\b(?:CREATE|DROP)\s+(?:TEMP(?:ORARY)?\s+)?(?:TABLE|INDEX|VIEW|TRIGGER)\b/i,
  /\bALTER\s+TABLE\b/i,
  /\bPRAGMA\s+[A-Za-z_][\w.]*/i,
  /\b(?:ATTACH|DETACH)\s+DATABASE\b/i,
  /\bWITH\s+(?:RECURSIVE\s+)?[A-Za-z_][\w]*\s*(?:\([^)]*\)\s*)?AS\s*\(/i,
];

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
 * Strips authority userinfo BEFORE splitting off `?query` and `#fragment` so credentials
 * containing `?` or `#` (e.g. `https://user:pa?ss@host.com/x`) never leak as hosts.
 */
function stripSchemeAuthorityUserinfo(afterScheme: string): string {
  const firstSlash = afterScheme.indexOf('/');
  const limit = firstSlash === -1 ? afterScheme.length : firstSlash;
  const firstQ = afterScheme.indexOf('?');
  const firstH = afterScheme.indexOf('#');
  const stdAuthEnd = Math.min(
    limit,
    firstQ === -1 ? afterScheme.length : firstQ,
    firstH === -1 ? afterScheme.length : firstH,
  );
  const atBeforeSlash = afterScheme.lastIndexOf('@', limit - 1);
  if (atBeforeSlash === -1) return afterScheme;
  if (atBeforeSlash < stdAuthEnd) {
    return afterScheme.slice(atBeforeSlash + 1);
  }
  // An `@` appeared after `?` or `#` but before the first `/`: treat it as userinfo when the
  // suffix looks like a host and the prefix isn't a real host followed by `key=value@...`.
  const beforeDelim = afterScheme.slice(0, stdAuthEnd);
  const betweenDelimAndAt = afterScheme.slice(stdAuthEnd + 1, atBeforeSlash);
  const candidateHost = (afterScheme.slice(atBeforeSlash + 1).split(/[/?#]/, 1)[0] ?? '').trim();
  const hostLooksValid =
    HOST_PREFIX.test(candidateHost) || (beforeDelim.includes(':') && SINGLE_LABEL_HOST.test(candidateHost));
  if (hostLooksValid && (!HOST_PREFIX.test(beforeDelim) || !betweenDelimAndAt.includes('='))) {
    return afterScheme.slice(atBeforeSlash + 1);
  }
  return afterScheme;
}

function stripQueryAndFragment(value: string): string {
  const hash = value.indexOf('#');
  const withoutHash = hash === -1 ? value : value.slice(0, hash);
  const question = withoutHash.indexOf('?');
  return question === -1 ? withoutHash : withoutHash.slice(0, question);
}

function isUrlLikeToken(token: string): boolean {
  if (token.length === 0) return false;
  if (URL_SCHEME_PREFIX.test(token)) return true;
  if (token.startsWith('//') && token.length > 2 && token[2] !== '/') return true;
  if (token.startsWith('/') && token.length > 1) return true;
  if (QUERY_PRESENT_TOKEN.test(token)) return true;
  if (token.includes('/')) {
    const qIdx = token.search(/[?#]/);
    const beforeQuery = qIdx === -1 ? token : token.slice(0, qIdx);
    const slash = beforeQuery.indexOf('/');
    const first = slash === -1 ? beforeQuery : beforeQuery.slice(0, slash);
    if (HOST_PREFIX.test(stripAuthorityUserinfo(first))) return true;
    if (ASCII_LETTER.test(beforeQuery)) return true;
  }
  return false;
}

function redactEmbeddedUrlTokens(text: string): string {
  return text.replace(WHITESPACE_TOKEN, (token) => {
    const leading = LEADING_WRAPPER.exec(token)?.[0] ?? '';
    const withoutLead = token.slice(leading.length);
    const trailing = TRAILING_WRAPPER.exec(withoutLead)?.[0] ?? '';
    const core = trailing.length > 0 ? withoutLead.slice(0, -trailing.length) : withoutLead;
    if (!isUrlLikeToken(core)) return token;
    return `${leading}${redactUrlToTemplate(core, Number.MAX_SAFE_INTEGER)}${trailing}`;
  });
}

/**
 * Returns whether `text` contains an unmasked SQL statement or clause (used to enforce
 * `privacy.storageRead: false` across every detail label, including orphan or non-DB labels).
 */
export function looksLikeRawSql(text: string): boolean {
  return SQL_PATTERNS.some((pattern) => pattern.test(text));
}

/**
 * Redacts a full URL to `host + path template` BEFORE truncating to `maxChars`.
 *
 * Strips scheme, `user:pass@` userinfo (even when credentials contain `?` or `#`), `?query`,
 * `#fragment`, and default `:80`/`:443` ports, and replaces identifying path segments (numeric IDs,
 * UUIDs, long hex hashes, JWTs, emails, and long opaque tokens) with `{id}`. Redaction always runs
 * on the full input before `safeTruncate` so sensitive query strings, userinfo, or segments past
 * the cut boundary never leak.
 */
export function redactUrlToTemplate(
  rawUrl: string,
  maxChars: number = MAX_SESSION_URL_TEMPLATE_CHARS,
): string {
  const cleaned = rawUrl.replace(CONTROL_OR_FORMAT_GLOBAL, '').trim();
  if (cleaned.length === 0) return '';

  let formatted: string;
  const schemeMatch = URL_SCHEME_PREFIX.exec(cleaned);
  if (schemeMatch) {
    const scheme = cleaned.slice(0, schemeMatch[0].length - 3).toLowerCase();
    const afterScheme = stripQueryAndFragment(
      stripSchemeAuthorityUserinfo(cleaned.slice(schemeMatch[0].length)),
    );
    const slash = afterScheme.indexOf('/');
    const rawAuthority = slash === -1 ? afterScheme : afterScheme.slice(0, slash);
    const rawPath = slash === -1 ? '/' : afterScheme.slice(slash);
    const host = normalizeAuthority(rawAuthority, scheme);
    formatted = `${host}${templatePath(rawPath)}`;
  } else if (cleaned.startsWith('//')) {
    const afterSlashes = stripQueryAndFragment(stripSchemeAuthorityUserinfo(cleaned.slice(2)));
    const slash = afterSlashes.indexOf('/');
    const rawAuthority = slash === -1 ? afterSlashes : afterSlashes.slice(0, slash);
    const rawPath = slash === -1 ? '/' : afterSlashes.slice(slash);
    const host = normalizeAuthority(rawAuthority, '');
    formatted = `${host}${templatePath(rawPath)}`;
  } else {
    const base = stripQueryAndFragment(cleaned);
    if (base.length === 0) return '';

    if (base.startsWith('/')) {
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
  }

  return safeTruncate(formatted, maxChars);
}

/**
 * Redacts an `api` span name (`METHOD target`, URL-like target, or custom label) BEFORE truncation.
 * Preserves the HTTP verb when present and templates every URL/path target regardless of scheme or
 * leading slash.
 */
export function redactApiSpanName(name: string, maxChars: number = MAX_SESSION_LABEL_CHARS): string {
  const cleaned = name.replace(CONTROL_OR_FORMAT_GLOBAL, ' ').trim();
  if (cleaned.length === 0) return '';

  const match = HTTP_METHODS_PREFIX.exec(cleaned);
  if (match) {
    const method = match[1]!;
    const target = match[2]!.trim();
    if (!/\s/.test(target) && isUrlLikeToken(target)) {
      const templated = redactUrlToTemplate(target, Number.MAX_SAFE_INTEGER);
      return safeTruncate(`${method} ${templated}`, maxChars);
    }
    return safeTruncate(`${method} ${redactFreeText(redactEmbeddedUrlTokens(target))}`, maxChars);
  }

  if (!/\s/.test(cleaned) && isUrlLikeToken(cleaned)) {
    return redactUrlToTemplate(cleaned, maxChars);
  }

  return safeTruncate(redactFreeText(redactEmbeddedUrlTokens(cleaned)), maxChars);
}

/** A `scheme://` URL start (any scheme, any case). The sticky form tests one position. */
const URL_SCHEME_ANYWHERE = /[a-z][a-z0-9+.-]*:\/\//gi;
const URL_SCHEME_HERE = /[a-z][a-z0-9+.-]*:\/\//iy;
/** Punctuation that closes the text around a URL rather than belonging to it (`(…)`, `,`, `;`, `*\/`…). */
const URL_TRAILING_PUNCTUATION = /(?:[)\]},;.:!?'">]|\*\/)+$/;
const WHITESPACE_CHAR = /\s/;

function urlSchemeStartsAt(text: string, index: number): boolean {
  URL_SCHEME_HERE.lastIndex = index;
  return URL_SCHEME_HERE.test(text);
}

/**
 * Templates every URL in plain text from SQL (a string literal's value, a comment's body, or bare text). Each URL
 * starts at a `scheme://` and runs to whitespace or the next `scheme://` (two URLs written together stay two URLs);
 * trailing punctuation is kept outside the template so path ids next to `)`, `,`, `;` or `*\/` are still found.
 */
function redactUrlsInSqlText(text: string): string {
  let out = '';
  let copied = 0;
  URL_SCHEME_ANYWHERE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = URL_SCHEME_ANYWHERE.exec(text)) !== null) {
    const start = match.index;
    let end = start + match[0].length;
    while (end < text.length && !WHITESPACE_CHAR.test(text[end]!) && !urlSchemeStartsAt(text, end)) end += 1;
    const raw = text.slice(start, end);
    const trailing = URL_TRAILING_PUNCTUATION.exec(raw)?.[0] ?? '';
    const url = raw.slice(0, raw.length - trailing.length);
    out += `${text.slice(copied, start)}${redactUrlToTemplate(url, Number.MAX_SAFE_INTEGER)}${trailing}`;
    copied = end;
    URL_SCHEME_ANYWHERE.lastIndex = end;
  }
  return out + text.slice(copied);
}

/**
 * Templates the URLs in SQL without touching the SQL around them. A small scanner tracks single- and double-quoted
 * text (a doubled quote is an escaped quote, not the end), `--` and `/* *\/` comments, and bare text. Literal values
 * are unescaped, have their URLs templated and are escaped again, so a URL's userinfo, query, fragment and path ids go
 * even when they contain `''`, and the SQL stays valid. Outside literals and comments only a real `scheme://` starts a
 * URL, so `?`, `?1` and `:name` placeholders, assignments, commas and division are kept as written. An unterminated
 * literal or comment runs to the end of the label and is still filtered (fail closed).
 */
function redactSqlUrls(sql: string): string {
  let out = '';
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i]!;
    if (ch === "'" || ch === '"') {
      let value = '';
      let j = i + 1;
      let closed = false;
      while (j < sql.length) {
        if (sql[j] === ch) {
          if (sql[j + 1] === ch) {
            value += ch;
            j += 2;
            continue;
          }
          closed = true;
          j += 1;
          break;
        }
        value += sql[j];
        j += 1;
      }
      out += `${ch}${redactUrlsInSqlText(value)
        .split(ch)
        .join(ch + ch)}${closed ? ch : ''}`;
      i = j;
    } else if (sql.startsWith('--', i)) {
      out += `--${redactUrlsInSqlText(sql.slice(i + 2))}`;
      i = sql.length;
    } else if (sql.startsWith('/*', i)) {
      const close = sql.indexOf('*/', i + 2);
      const bodyEnd = close === -1 ? sql.length : close;
      out += `/*${redactUrlsInSqlText(sql.slice(i + 2, bodyEnd))}${close === -1 ? '' : '*/'}`;
      i = close === -1 ? sql.length : close + 2;
    } else if (urlSchemeStartsAt(sql, i)) {
      // A bare URL in the SQL itself runs to whitespace or a quote.
      let j = i;
      while (j < sql.length && !WHITESPACE_CHAR.test(sql[j]!) && sql[j] !== "'" && sql[j] !== '"') j += 1;
      out += redactUrlsInSqlText(sql.slice(i, j));
      i = j;
    } else {
      out += ch;
      i += 1;
    }
  }
  return out;
}

/**
 * Masks a `db` span label when `storageReadAllowed` is false; otherwise templates the URLs in it (as in every other
 * label: Storage read only decides SQL masking, and SQL-aware boundaries keep the query itself intact) and redacts
 * free-text credentials before truncating safely.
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
    label: safeTruncate(redactFreeText(redactSqlUrls(cleaned)), maxChars),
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
 * - `image` and other spans: URL-like tokens (any scheme, scheme-less, or relative path) templated
 *   before `redactFreeText` and `safeTruncate`.
 * - When `storageReadAllowed` is false, any non-`db` label matching `looksLikeRawSql` (before or
 *   after truncation) is also masked to `[hidden: storage read disabled]` (without `labelHidden`) so
 *   writer and validator SQL policies agree across every span kind.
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
  const fullRedacted =
    kind === 'api'
      ? redactApiSpanName(name, Number.MAX_SAFE_INTEGER)
      : redactFreeText(
          redactEmbeddedUrlTokens(name.replace(CONTROL_OR_FORMAT_GLOBAL, ' ').replace(/\s+/g, ' ').trim()),
        );
  const redacted = safeTruncate(fullRedacted, maxChars);
  if (!options.storageReadAllowed && (looksLikeRawSql(fullRedacted) || looksLikeRawSql(redacted))) {
    return { name: DB_LABEL_HIDDEN };
  }
  return { name: redacted };
}
