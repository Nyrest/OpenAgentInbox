import { z } from "zod";

export const errorCodeSchema = z.enum([
  "unauthorized", "forbidden", "not_found", "conflict", "validation_error", "decision_model_missing",
  "ssrf_blocked", "internal_error", "rate_limited", "domain_not_allowed", "payload_too_large",
]);
export const errorEnvelopeSchema = z.object({
  error: z.object({
    code: errorCodeSchema,
    message: z.string(),
    details: z.record(z.string(), z.unknown()).optional(),
  }),
});
export type ErrorCode = z.infer<typeof errorCodeSchema>;
export type ErrorEnvelope = z.infer<typeof errorEnvelopeSchema>;

export class AppError extends Error {
  constructor(
    public readonly code: ErrorCode,
    message: string,
    public readonly status: number,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = new.target.name;
  }

  toEnvelope(): ErrorEnvelope {
    return { error: { code: this.code, message: this.message, ...(this.details && { details: this.details }) } };
  }
}

export class UnauthorizedError extends AppError {
  constructor(message = "Authentication required") { super("unauthorized", message, 401); }
}

export class ForbiddenError extends AppError {
  constructor(message = "Permission denied") { super("forbidden", message, 403); }
}

export class DomainNotAllowedError extends AppError {
  constructor() { super("domain_not_allowed", "This API key cannot use the requested domain.", 403); }
}

export class NotFoundError extends AppError {
  constructor(message = "Resource unavailable") { super("not_found", message, 404); }
}

export class ConflictError extends AppError {
  constructor(message = "Resource conflict") { super("conflict", message, 409); }
}

export class ValidationError extends AppError {
  constructor(message = "Invalid input", details?: Record<string, unknown>, code: "validation_error" | "decision_model_missing" = "validation_error") {
    super(code, message, code === "decision_model_missing" ? 422 : 400, details);
  }
}

export class PayloadTooLargeError extends AppError {
  constructor(message = "Request exceeds the size limit") { super("payload_too_large", message, 413); }
}

export class SsrfBlockedError extends AppError {
  constructor(message = "External address blocked") { super("ssrf_blocked", message, 400); }
}

export class RateLimitedError extends AppError {
  constructor(public readonly retryAfter: number) { super("rate_limited", "Too many requests", 429); }
}
