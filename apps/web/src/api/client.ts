import type { ApiErrorBody } from '@hearth/shared';

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

/**
 * One place that knows how to talk to Hearth. The CSRF header is sent on every
 * call; it is only meaningful on changes.
 */
export async function apiRequest<T>(path: string, init: RequestInit = {}): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`/api/v1${path}`, {
      ...init,
      credentials: 'same-origin',
      // A wedged request must fail rather than leave the page waiting forever.
      // Long enough for a stop that uses its whole shutdown grace period.
      signal: init.signal ?? AbortSignal.timeout(30_000),
      headers: {
        ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
        'x-hearth-csrf': '1',
        ...init.headers,
      },
    });
  } catch {
    throw new ApiError(0, 'UNREACHABLE', 'Hearth took too long to answer. Try again.');
  }

  if (response.status === 204) return undefined as T;

  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const error = (body as ApiErrorBody | null)?.error;
    throw new ApiError(
      response.status,
      error?.code ?? 'UNKNOWN',
      error?.message ?? 'Hearth could not finish that. Try again in a moment.',
    );
  }
  return body as T;
}

export function apiGet<T>(path: string): Promise<T> {
  return apiRequest<T>(path);
}

export function apiPost<T>(path: string, payload?: unknown): Promise<T> {
  return apiRequest<T>(path, {
    method: 'POST',
    body: payload ? JSON.stringify(payload) : undefined,
  });
}

export function apiPut<T>(path: string, payload?: unknown): Promise<T> {
  return apiRequest<T>(path, {
    method: 'PUT',
    body: payload ? JSON.stringify(payload) : undefined,
  });
}

export function apiPatch<T>(path: string, payload?: unknown): Promise<T> {
  return apiRequest<T>(path, {
    method: 'PATCH',
    body: payload ? JSON.stringify(payload) : undefined,
  });
}

export function apiDelete<T>(path: string, payload?: unknown): Promise<T> {
  return apiRequest<T>(path, {
    method: 'DELETE',
    body: payload ? JSON.stringify(payload) : undefined,
  });
}
