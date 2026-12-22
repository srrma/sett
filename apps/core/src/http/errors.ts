import type { ApiErrorBody } from '@hearth/shared';
import type { z } from 'zod';

/**
 * Every failure the API reports is one of these: a machine code, a sentence a
 * person can act on, and technical detail for the log.
 */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly detail?: string;
  readonly extra?: Record<string, unknown>;

  constructor(
    status: number,
    code: string,
    message: string,
    detail?: string,
    extra?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.detail = detail;
    this.extra = extra;
  }
}

export function unauthenticated(): ApiError {
  return new ApiError(401, 'UNAUTHENTICATED', 'Sign in to continue.');
}

export function forbidden(message = 'Your account cannot do that.'): ApiError {
  return new ApiError(403, 'FORBIDDEN', message);
}

export function notFound(message = 'Hearth has nothing with that name.'): ApiError {
  return new ApiError(404, 'NOT_FOUND', message);
}

export function conflict(code: string, message: string): ApiError {
  return new ApiError(409, code, message);
}

export function refused(code: string, message: string, detail?: string): ApiError {
  return new ApiError(422, code, message, detail);
}

export function tooManyRequests(
  message = 'Too many attempts. Wait a moment and try again.',
): ApiError {
  return new ApiError(429, 'RATE_LIMITED', message);
}

export function parseBody<T>(schema: z.ZodType<T>, body: unknown): T {
  const result = schema.safeParse(body);
  if (result.success) return result.data;
  const detail = result.error.issues
    .map((issue) => (issue.path.length > 0 ? issue.path.join('.') : 'body'))
    .join(', ');
  throw new ApiError(
    400,
    'VALIDATION_FAILED',
    'Some of the details Hearth received were not usable.',
    detail,
  );
}

export type FailureShape = { status: number; body: ApiErrorBody };

export function toFailure(error: unknown, requestId: string): FailureShape {
  if (error instanceof ApiError) {
    return {
      status: error.status,
      body: {
        error: {
          ...error.extra,
          code: error.code,
          message: error.message,
          detail: error.detail,
          requestId,
        },
      } as ApiErrorBody,
    };
  }

  const statusCode = statusOf(error);
  if (statusCode === 404) {
    return {
      status: 404,
      body: {
        error: {
          code: 'NOT_FOUND',
          message: 'Hearth has nothing at that address.',
          requestId,
        },
      },
    };
  }
  if (statusCode === 413) {
    return {
      status: 413,
      body: {
        error: {
          code: 'TOO_LARGE',
          message: 'That was too much for Hearth to take in one request. Send a smaller file.',
          requestId,
        },
      },
    };
  }
  if (statusCode !== null && statusCode >= 400 && statusCode < 500) {
    return {
      status: statusCode,
      body: {
        error: {
          code: 'BAD_REQUEST',
          message: 'Hearth could not use that request.',
          requestId,
        },
      },
    };
  }

  return {
    status: 500,
    body: {
      error: {
        code: 'INTERNAL_ERROR',
        message:
          'Something went wrong on the machine. Try again; if it keeps happening, check the log.',
        requestId,
      },
    },
  };
}

function statusOf(error: unknown): number | null {
  if (error && typeof error === 'object' && 'statusCode' in error) {
    const value = (error as { statusCode?: unknown }).statusCode;
    if (typeof value === 'number') return value;
  }
  return null;
}
