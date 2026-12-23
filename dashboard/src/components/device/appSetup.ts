export type Target = { serial: string; packageName: string };
export type Permission = { name: string; granted: boolean };
export type Notification = { title: string | null; postTime: string | null; systemRedacted: boolean };

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export async function request(path: string, body?: File | Record<string, unknown>, signal?: AbortSignal) {
  const response = await fetch('/api/' + path, {
    method: body ? 'POST' : 'GET',
    headers: {
      'X-Lionscope-Settings': '1',
      ...(body
        ? { 'Content-Type': body instanceof File ? 'application/octet-stream' : 'application/json' }
        : {}),
    },
    ...(body ? { body: body instanceof File ? body : JSON.stringify(body) } : {}),
    ...(signal ? { signal } : {}),
  });
  const data: unknown = await response.json().catch(() => null);
  if (!response.ok || !record(data) || data.ok !== true || !record(data.result))
    throw new Error(
      record(data) && typeof data.error === 'string' ? data.error : 'The device request failed.',
    );
  return data.result;
}

export async function permissions(target: Target, signal: AbortSignal) {
  const data = await request(
    'app-setup/permissions?' + new URLSearchParams({ ...target, runtimeOnly: 'true' }),
    undefined,
    signal,
  );
  const entries: unknown = data.permissions;
  if (
    data.serial !== target.serial ||
    data.packageName !== target.packageName ||
    !Array.isArray(entries) ||
    !entries.every(
      (p: unknown): p is Permission =>
        record(p) && typeof p.name === 'string' && typeof p.granted === 'boolean',
    )
  )
    throw new Error('Invalid permission list.');
  return entries;
}

export async function notifications(target: Target, signal: AbortSignal) {
  const data = await request('notifications?' + new URLSearchParams(target), undefined, signal);
  const entries: unknown = data.notifications;
  if (
    data.serial !== target.serial ||
    data.packageName !== target.packageName ||
    !Array.isArray(entries) ||
    !entries.every(
      (n: unknown): n is Notification =>
        record(n) &&
        (n.title === null || typeof n.title === 'string') &&
        (n.postTime === null || typeof n.postTime === 'string') &&
        typeof n.systemRedacted === 'boolean',
    )
  )
    throw new Error('Invalid notification list.');
  return entries;
}

export function failure(error: unknown) {
  return error instanceof Error ? error.message : 'Device request failed. Check the device before retrying.';
}
