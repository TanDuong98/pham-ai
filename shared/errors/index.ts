/**
 * Typed errors. Every error carries a stable `code` so the CLI and logs can
 * react without string matching.
 */

export type ErrorCode =
  | "VALIDATION_FAILED"
  | "NOT_FOUND"
  | "ALREADY_EXISTS"
  | "INVALID_TRANSITION"
  | "REVIEW_ERROR"
  | "AGENT_FAILED"
  | "PROJECT_LOCKED"
  | "LOCK_UNSUPPORTED"
  | "PENDING_INTEGRATION"
  | "AUTOMATION_ERROR"
  | "CONFIG_ERROR";

export class PhamCaError extends Error {
  readonly code: ErrorCode;
  readonly details: unknown;

  constructor(code: ErrorCode, message: string, details?: unknown, options?: { cause?: unknown }) {
    super(message, options);
    this.name = new.target.name;
    this.code = code;
    this.details = details;
  }
}

export class ValidationError extends PhamCaError {
  readonly issues: string[];
  constructor(message: string, issues: string[] = []) {
    super("VALIDATION_FAILED", message, { issues });
    this.issues = issues;
  }
}

export class NotFoundError extends PhamCaError {
  constructor(message: string) {
    super("NOT_FOUND", message);
  }
}

export class AlreadyExistsError extends PhamCaError {
  constructor(message: string) {
    super("ALREADY_EXISTS", message);
  }
}

export class InvalidTransitionError extends PhamCaError {
  constructor(message: string, details?: unknown) {
    super("INVALID_TRANSITION", message, details);
  }
}

export class ReviewError extends PhamCaError {
  constructor(message: string) {
    super("REVIEW_ERROR", message);
  }
}

export class AgentError extends PhamCaError {
  constructor(message: string, details?: unknown, options?: { cause?: unknown }) {
    super("AGENT_FAILED", message, details, options);
  }
}

export class ProjectLockedError extends PhamCaError {
  constructor(message: string, details?: unknown) {
    super("PROJECT_LOCKED", message, details);
  }
}

/** The filesystem lacks the atomic operation the lock protocol needs; we fail closed. */
export class LockUnsupportedError extends PhamCaError {
  constructor(message: string, details?: unknown) {
    super("LOCK_UNSUPPORTED", message, details);
  }
}

/** Thrown when a capability needs an integration that is not implemented yet. */
export class PendingIntegrationError extends PhamCaError {
  constructor(integration: string, requirement: string) {
    super("PENDING_INTEGRATION", `${integration} is a pending integration: ${requirement}`, {
      integration,
    });
  }
}

export class AutomationError extends PhamCaError {
  constructor(message: string, details?: unknown, options?: { cause?: unknown }) {
    super("AUTOMATION_ERROR", message, details, options);
  }
}

export class ConfigError extends PhamCaError {
  constructor(message: string) {
    super("CONFIG_ERROR", message);
  }
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
