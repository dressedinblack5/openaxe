import { Schema } from "effect"

/**
 * Runtime CLI not found on this machine.
 * suggestion: the CLI install command for that runtime.
 */
export class RuntimeCliMissingError extends Schema.TaggedErrorClass<RuntimeCliMissingError>()(
  "RuntimeCliMissingError",
  {
    /** Human-readable message: "Codex CLI not found. Install: npm i -g @openai/codex" */
    message: Schema.String,
  }
) {}

/**
 * CLI is installed but not authenticated.
 * suggestion: the CLI login command.
 */
export class RuntimeNotAuthenticatedError extends Schema.TaggedErrorClass<RuntimeNotAuthenticatedError>()(
  "RuntimeNotAuthenticatedError",
  {
    message: Schema.String,
  }
) {}

/**
 * CLI version is too old for the features we need.
 */
export class RuntimeUnsupportedVersionError extends Schema.TaggedErrorClass<RuntimeUnsupportedVersionError>()(
  "RuntimeUnsupportedVersionError",
  {
    message: Schema.String,
    /** Detected version string from the CLI. */
    version: Schema.String,
  }
) {}

/**
 * CLI produced output we cannot parse (malformed JSONL, unexpected structure).
 */
export class RuntimeMalformedOutputError extends Schema.TaggedErrorClass<RuntimeMalformedOutputError>()(
  "RuntimeMalformedOutputError",
  {
    message: Schema.String,
    /** The raw unparsable line or partial output. */
    raw: Schema.String,
  }
) {}

/**
 * CLI process exited with non-zero code or was killed unexpectedly.
 */
export class RuntimeUnexpectedExitError extends Schema.TaggedErrorClass<RuntimeUnexpectedExitError>()(
  "RuntimeUnexpectedExitError",
  {
    message: Schema.String,
    /** Process exit code (null if killed by signal). */
    code: Schema.NullOr(Schema.Number),
    /** Last stderr output before exit. */
    stderr: Schema.String,
  }
) {}

/** Duplicate runtime id — expected error for plugin registration. */
export class RuntimeDuplicateError extends Schema.TaggedErrorClass<RuntimeDuplicateError>()(
  "RuntimeDuplicateError",
  {
    message: Schema.String,
    runtimeId: Schema.String,
  }
) {}

/** Runtime not found — expected error for lookup. */
export class RuntimeNotFoundError extends Schema.TaggedErrorClass<RuntimeNotFoundError>()(
  "RuntimeNotFoundError",
  {
    message: Schema.String,
    runtimeId: Schema.String,
  }
) {}

/** Plugin runtime registration denied — explicit permission required. */
export class RuntimePermissionDeniedError extends Schema.TaggedErrorClass<RuntimePermissionDeniedError>()(
  "RuntimePermissionDeniedError",
  {
    message: Schema.String,
    runtimeId: Schema.String,
  }
) {}

/** Invalid runtime definition (bad id, empty models, etc.). */
export class RuntimeInvalidDefinitionError extends Schema.TaggedErrorClass<RuntimeInvalidDefinitionError>()(
  "RuntimeInvalidDefinitionError",
  {
    message: Schema.String,
    reason: Schema.String,
  }
) {}
