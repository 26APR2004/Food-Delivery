export interface ErrorPayload {
  error: {
    code: string;
    message: string;
    details: unknown;
  };
}

export class AppError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly details: unknown;

  constructor(statusCode: number, code: string, message: string, details: unknown = null) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }

  toResponse(): ErrorPayload {
    return {
      error: {
        code: this.code,
        message: this.message,
        details: this.details,
      },
    };
  }
}

export const Errors = {
  badRequest: (code: string, message: string, details: unknown = null) =>
    new AppError(400, code, message, details),
  unauthorized: (message = 'Authentication required', code = 'UNAUTHORIZED', details: unknown = null) =>
    new AppError(401, code, message, details),
  forbidden: (message = 'You do not have permission to perform this action', code = 'FORBIDDEN', details: unknown = null) =>
    new AppError(403, code, message, details),
  notFound: (message = 'Resource not found', code = 'NOT_FOUND', details: unknown = null) =>
    new AppError(404, code, message, details),
  conflict: (code: string, message: string, details: unknown = null) =>
    new AppError(409, code, message, details),
  unprocessable: (code: string, message: string, details: unknown = null) =>
    new AppError(422, code, message, details),
  tooManyRequests: (message = 'Too many requests', details: unknown = null) =>
    new AppError(429, 'RATE_LIMIT_EXCEEDED', message, details),
};
