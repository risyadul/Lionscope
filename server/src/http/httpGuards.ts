/**
 * Shared loopback Host, Origin, and JSON Content-Type guards for local HTTP and WebSocket routes.
 */

const LOOPBACK_HOSTNAMES: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '[::1]']);

/** Host header must name a loopback host (any port) — defeats DNS rebinding. */
export function isAllowedHost(host: string | undefined): boolean {
  if (!host) return false;
  try {
    return LOOPBACK_HOSTNAMES.has(new URL(`http://${host}`).hostname);
  } catch {
    return false;
  }
}

/** Host names this server on loopback at its own port (stricter than the dashboard's any-port check). */
export function isAgentHost(host: string | undefined, port: number): boolean {
  if (!host) return false;
  try {
    const url = new URL(`http://${host}`);
    return LOOPBACK_HOSTNAMES.has(url.hostname) && url.port === String(port);
  } catch {
    return false;
  }
}

/** `application/json`, with or without parameters. */
export function isJsonContentType(value: string | undefined): boolean {
  return value?.split(';')[0]?.trim().toLowerCase() === 'application/json';
}

/** Exact match of the serialized origin (scheme + host + port) against the allowlist. */
export function isAllowedOrigin(origin: string | undefined, allowed: ReadonlySet<string>): boolean {
  if (!origin) return false;
  try {
    return allowed.has(new URL(origin).origin);
  } catch {
    return false;
  }
}
