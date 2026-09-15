import type { Effect, Stream } from "effect"
import type { LLMEvent } from "@opencode-ai/llm"
import type { FilePart } from "ai"

// ponytail: kept separate from errors.ts so types can be imported
// without pulling Schema.TaggedErrorClass (avoids cycles in adapters)

/**
 * Authentication status for a runtime CLI.
 * - `true`: CLI is installed and authenticated.
 * - `false`: CLI is installed but NOT authenticated (run `cli login`).
 * - `'unknown'`: CLI may or may not be installed; cannot determine auth
 *   without side-effects (e.g. no process check in tests).
 */
export type AuthStatus = boolean | "unknown"

/**
 * One coherently validated runtime installation.
 * Produced by a runtime-specific resolver that checks the executable AND its
 * required companion layout — never "binary exists" alone.
 */
export interface ResolvedInstall {
  /** Exact executable to use for every operation (version/auth/stream). */
  readonly executable: string
  /** Parsed version string from a bounded `--version` probe. */
  readonly version: string
  /** False when required companion components are missing. */
  readonly complete: boolean
  /** Safe human-readable reason when incomplete (no stack traces). */
  readonly reason: string | null
  /** Where this candidate came from (env/canonical/sandbox/PATH). */
  readonly source: string
}

/**
 * Input passed to `RuntimeAdapter.stream()`.
 * One prompt → one response (spawn-per-prompt for Phase 1).
 */
export interface RuntimeStreamInput {
  readonly model: string // full runtime model id, e.g. "runtime:codex:gpt-5.2-codex"
  readonly prompt: string
  /** OpenAxe session id — lets adapters resume a native thread across prompts. */
  readonly sessionId?: string
  /** Normalized OpenAxe file parts from the current user message. */
  readonly attachments: ReadonlyArray<{
    readonly data: FilePart["data"]
    readonly mime: string
    readonly filename?: string
  }>
  readonly cwd: string
  readonly signal?: AbortSignal
}

/**
 * Neutral events emitted by a runtime definition before the host translates
 * them into its internal LLM event protocol.
 */
export type RuntimeEvent =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "reasoning"; readonly text: string }
  | { readonly type: "tool_call"; readonly id: string; readonly name: string; readonly input: unknown; readonly providerExecuted?: boolean }
  | { readonly type: "tool_result"; readonly id: string; readonly name: string; readonly result: unknown; readonly isError?: boolean }
  | { readonly type: "error"; readonly message: string; readonly retryable?: boolean }

/**
 * Declarative runtime contract accepted by the built-in extension registry.
 * It deliberately shares the adapter's auth and stream-input contracts.
 */
export interface RuntimeDefinition {
  readonly id: string
  readonly label: string
  readonly models: ReadonlyArray<string>
  readonly checkAuth: () => Promise<AuthStatus>
  readonly stream: (input: RuntimeStreamInput) => Stream.Stream<RuntimeEvent, never>
}

/**
 * The core contract every external runtime implements.
 *
 * Adapters translate CLI output into `LLMEvent` — the session processor,
 * TUI, and EventV2 bridge render them with zero changes.
 *
 * Invariants:
 * - `stream()` emits `TextEvent` chunks, `ToolCall` with `providerExecuted: true`,
 *   and a terminal `FinishEvent`.
 * - On error the stream yields a `ProviderError` and completes (never throws
 *   an Effect defect).
 * - Cancelled streams emit a terminal `FinishEvent` with `reason: 'other'`.
 */
export interface RuntimeAdapter {
  /** Unique id — matches `runtime:<id>:` prefix, e.g. "codex". */
  readonly id: string

  /** Human label for UI: "Codex CLI", "Claude Code", etc. */
  readonly label: string

  /** Models this runtime can serve (short ids only, e.g. "gpt-5.2-codex"). */
  readonly models: ReadonlyArray<string>

  /** Check if the runtime is installed and authenticated. */
  checkAuth(): Effect.Effect<AuthStatus, never>

  /**
   * Ordered binary candidates to spawn for this runtime
   * (env override → install paths → PATH). Optional so plugin-defined
   * runtimes keep working — absent means "no local CLI to probe".
   */
  readonly binaries?: () => ReadonlyArray<string>

  /**
   * Official interactive login args (must run in a PTY).
   * Null/undefined = this runtime has no official login flow.
   */
  readonly loginArgs?: () => ReadonlyArray<string> | null

  /**
   * Official non-interactive logout args.
   * Null/undefined = this runtime has no official logout command.
   */
  readonly logoutArgs?: () => ReadonlyArray<string> | null

  /**
   * Resolve ONE coherent installation (executable + companion layout).
   * Optional so plugin-defined runtimes keep working — absent means the
   * legacy "first binary that answers --version" path applies.
   * When present, version/auth/stream/status must all use its executable.
   */
  readonly resolveInstall?: () => Effect.Effect<ResolvedInstall | null, never>

  /**
   * Run one prompt and stream LLMEvents back.
   * The stream must complete (finish or error) — never hang.
   */
  stream(input: RuntimeStreamInput): Stream.Stream<LLMEvent, never>
}

/**
 * A registered runtime extension — the runtime plus its registration metadata.
 */
export interface RuntimeExtension {
  /** Unique id (must match RuntimeAdapter.id). */
  readonly id: string
  /** Human-readable label for the Extensions TUI screen. */
  readonly label: string
  /** The runtime adapter implementation. */
  readonly runtime: RuntimeAdapter
}
