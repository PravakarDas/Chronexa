// Typed authorization and service errors. Each maps to an HTTP status so
// Server Actions, REST handlers and MCP tools report them consistently.
export type AuthzErrorCode =
  | "UNAUTHENTICATED"
  | "NO_ACCESS"
  | "FORBIDDEN"
  | "UNKNOWN_PERMISSION"
  | "MODULE_DISABLED"
  | "MISSING_PREREQUISITE"
  | "FIELD_FORBIDDEN"
  | "NOT_FOUND"
  | "CONFLICT"
  | "VALIDATION"
  | "RATE_LIMITED";

const STATUS: Record<AuthzErrorCode, number> = {
  UNAUTHENTICATED: 401,
  NO_ACCESS: 403,
  FORBIDDEN: 403,
  UNKNOWN_PERMISSION: 403,
  MODULE_DISABLED: 403,
  MISSING_PREREQUISITE: 403,
  FIELD_FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  VALIDATION: 422,
  RATE_LIMITED: 429,
};

export class AppError extends Error {
  readonly code: AuthzErrorCode;
  readonly status: number;
  readonly details?: Record<string, unknown>;

  constructor(
    code: AuthzErrorCode,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "AppError";
    this.code = code;
    this.status = STATUS[code];
    this.details = details;
  }
}

export const unauthenticated = () =>
  new AppError("UNAUTHENTICATED", "Sign in to continue.");
export const forbidden = (
  message = "You do not have permission to do that.",
  details?: Record<string, unknown>,
) => new AppError("FORBIDDEN", message, details);
export const notFound = (message = "Not found.") =>
  new AppError("NOT_FOUND", message);
export const conflict = (message: string, details?: Record<string, unknown>) =>
  new AppError("CONFLICT", message, details);
export const validation = (
  message: string,
  details?: Record<string, unknown>,
) => new AppError("VALIDATION", message, details);

export const rateLimited = (message: string) =>
  new AppError("RATE_LIMITED", message);

export function isAppError(e: unknown): e is AppError {
  return e instanceof AppError;
}
