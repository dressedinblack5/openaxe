/**
 * Codex CLI process boundary.
 *
 * Runs `codex exec --json` (spawn-per-prompt, Phase 1 — no resume) and streams
 * the parsed + translated output as `LLMEvent`.
 *
 * Error handling:
 * - CLI missing (spawn failure) → emits a `ProviderError` and completes.
 * - Non-zero exit with no usable output → emits a `ProviderError`.
 * - Cancellation (signal aborted) → kills the process tree and emits a
 *   terminal `Finish` with reason `"other"` (the schema-valid cancel reason).
 */
import { spawn, stop, type Child } from "@/util/process"
import type { Stream } from "effect/Stream"
import { Effect } from "effect"
import { concat, flatMap, fromIterable, make, scoped, tap, unwrap } from "effect/Stream"
import { LLMEvent } from "@opencode-ai/llm"
import { codexBinaryCandidates, isBinaryNotFoundError } from "./binary"
import { jsonlFrames } from "./jsonl"
import { createCodexTranslator } from "./translate"

export interface CodexExecOptions {
  readonly cwd: string
  /** Short model id, e.g. "gpt-5.2-codex". */
  readonly model?: string
  readonly prompt: string
  /** Paths passed to Codex as vision inputs. */
  readonly images?: ReadonlyArray<string>
  readonly signal?: AbortSignal
  /**
   * Pinned executable from the coherent resolver. When provided, exactly
   * this binary is spawned (same one version/auth/status used) instead of
   * rescanning candidates. Absent preserves the legacy candidate scan.
   */
  readonly executable?: string
  /**
   * Injected spawner for tests (fake process/spawner boundary). Defaults to
   * `spawn` from `@/util/process`. Keep the real command vector unchanged.
   */
  readonly spawner?: (cmd: string[], opts: Parameters<typeof spawn>[1]) => Child
  /**
   * Native thread to resume (`codex exec resume <id>`). Absent preserves the
   * legacy fresh-thread behavior.
   */
  readonly threadId?: string
  /** Called once per stream with the new thread id from `thread.started`. */
  readonly onThreadId?: (id: string) => void
}

/** Build the `codex exec --json` argument vector. */
function codexArgs(options: CodexExecOptions): string[] {
  // ponytail: `exec resume` rejects -s/--sandbox — same policy via -c sandbox_mode
  // ponytail: `resume` takes flags before the `<SESSION_ID> [PROMPT]`
  // positionals — anything flag-like after them is rejected as unexpected.
  // ponytail: verified against real codex-cli 0.154.0 (`exec resume --help`):
  // usage is `resume [OPTIONS] [SESSION_ID] [PROMPT]` with `-i/--image`
  // accepted both before the id and after the prompt (bogus-id probes reach
  // the runtime "no rollout found" error either way), so prompt-then---image
  // mirrors the fresh path and parses.
  if (options.threadId) {
    const args = ["exec", "--json", "--skip-git-repo-check", "--cd", options.cwd, "-c", "sandbox_mode=workspace-write"]
    if (options.model) args.push("--model", options.model)
    args.push("resume", options.threadId)
    return pushPromptAndImages(args, options)
  }
  const args = ["exec", "--json", "--skip-git-repo-check", "--cd", options.cwd, "--sandbox", "workspace-write"]
  if (options.model) args.push("--model", options.model)
  return pushPromptAndImages(args, options)
}

function pushPromptAndImages(args: string[], options: CodexExecOptions): string[] {
  const images = options.images ?? []
  // Codex 0.154.0 defines --image as `<FILE>...`; a prompt after the last
  // image flag is consumed as another image and Codex then reads stdin.
  args.push(options.prompt.trim() || (images.length > 0 ? "Describe the attached image." : options.prompt))
  for (const image of images) args.push("--image", image)
  return args
}

/** Thread id from a `thread.started` frame — top-level in current CLI, payload-tolerant. */
function threadIdOf(frame: Record<string, unknown> | null): string | null {
  if (!frame || frame.type !== "thread.started") return null
  if (typeof frame.thread_id === "string" && frame.thread_id) return frame.thread_id
  const payload = frame.payload as Record<string, unknown> | undefined
  return typeof payload?.thread_id === "string" && payload.thread_id ? payload.thread_id : null
}

/** Translate one frame into LLMEvents (empty for ignored frames). */
function eventsForFrame(
  translate: (frame: Record<string, unknown>) => readonly LLMEvent[] | undefined,
  frame: Record<string, unknown> | null,
): ReadonlyArray<LLMEvent> {
  if (frame === null) return []
  return translate(frame) ?? []
}

/**
 * Spawn `codex exec --json` and translate its output into LLMEvents.
 *
 * The process is spawned inside a scoped effect so it is killed (taskkill tree
 * on Windows) if the consumer stops the stream early. Emits text/reasoning/
 * tool-call events, plus a `provider-error` on CLI failure and a terminal
 * `finish` (reason "other" on cancellation, else "stop").
 */
function spawnWithCandidates(
  args: string[],
  opts: Parameters<typeof spawn>[1],
  spawner: (cmd: string[], o: Parameters<typeof spawn>[1]) => Child,
): Child {
  const candidates = codexBinaryCandidates()
  let lastErr: unknown = undefined
  for (const bin of candidates) {
    try {
      const child = spawner([bin, ...args], opts)
      if (!child.stdout) {
        const err = new Error(`ENOENT: ${bin}`)
        if (!isBinaryNotFoundError(err)) throw err
        lastErr = err
        continue
      }
      return child
    } catch (err) {
      if (!isBinaryNotFoundError(err)) throw err
      lastErr = err
    }
  }
  return { spawnError: (lastErr as Error) ?? new Error("codex: not found") } as unknown as Child
}

export function codexExec(options: CodexExecOptions): Stream<LLMEvent, never> {
  return scoped(
    unwrap(
      Effect.gen(function* () {
        const child = yield* Effect.acquireRelease(
          Effect.sync(() => {
            const args = codexArgs(options)
            const opts = { cwd: options.cwd, stdout: "pipe" as const, stderr: "pipe" as const, abort: options.signal }
            if (options.spawner) {
              try {
                return options.spawner([options.executable ?? "codex", ...args], opts)
              } catch (err) {
                return { spawnError: err as Error } as unknown as Child
              }
            }
            // ponytail: pinned executable wins — same install version/auth
            // probed. Legacy candidate scan only when nothing was resolved.
            if (options.executable) {
              try {
                return spawn([options.executable, ...args], opts)
              } catch (err) {
                return { spawnError: err as Error } as unknown as Child
              }
            }
            try {
              return spawnWithCandidates(args, opts, spawn)
            } catch (err) {
              return { spawnError: err as Error } as unknown as Child
            }
          }),
          (child) => Effect.promise(() => stop(child)),
        )

        // One translator per spawned process so concurrent streams never
        // share text/tool id counters. onThreadId stays independent of
        // translate (fires via threadIdOf below).
        const translator = createCodexTranslator()

        if (!child.stdout) {
          // Spawn failed (missing binary or a fake whose stdout is absent).
          // ponytail: log the cause at the spawn site — the user-facing
          // providerError below carries only the short message.
          const cause = (child as unknown as { spawnError?: unknown }).spawnError
          if (cause) yield* Effect.logWarning("codex spawn failed", { cause })
          return make(LLMEvent.providerError({ message: spawnErrorMessage(child), retryable: false }))
        }

        // stderr is captured to include in an eventual failure message.
        const stderrChunks: string[] = []
        if (child.stderr) {
          child.stderr.setEncoding("utf8")
          child.stderr.on("data", (chunk: string) => stderrChunks.push(chunk))
        }

        // Stream + translate frames; append a terminal based on exit signal.
        return jsonlFrames(child.stdout).pipe(
          tap((frame) => {
            const id = threadIdOf(frame)
            return id && options.onThreadId ? Effect.sync(() => options.onThreadId!(id)) : Effect.void
          }),
          flatMap((frame) => fromIterable(eventsForFrame(translator.translate, frame))),
          concat(terminalEvents(child, stderrChunks, options.signal)),
        )
      }),
    ),
  )
}

function spawnErrorMessage(child: Child): string {
  const err = (child as unknown as { spawnError?: NodeJS.ErrnoException }).spawnError
  if (!err) return "codex: process failed to start (is the Codex CLI installed?)"
  const qualifiers = [err.code, typeof err.errno === "number" ? `errno ${err.errno}` : ""].filter(Boolean).join(" ")
  const detail = err.message ? `: ${err.message}` : ""
  const tag = qualifiers ? ` [${qualifiers}]` : ""
  return `codex: process failed to start${tag}${detail} (is the Codex CLI installed?)`
}

function terminalEvents(child: Child, stderrChunks: string[], signal?: AbortSignal): Stream<LLMEvent, never> {
  return scoped(
    unwrap(
      Effect.gen(function* () {
        // ponytail: abort wins over the exit code and is checked BEFORE
        // waiting on the child, so a killed process still reports cancel.
        if (signal?.aborted) return make(LLMEvent.finish({ reason: "other" }))
        const code = yield* Effect.promise(() => child.exited.catch(() => 1))
        if (signal?.aborted) return make(LLMEvent.finish({ reason: "other" }))
        const stderr = stderrChunks.join("").trim()
        const event: LLMEvent =
          code === 0
            ? LLMEvent.finish({ reason: "stop" })
            : LLMEvent.providerError({
                message: stderr ? `codex exited with code ${code}: ${stderr}` : `codex exited with code ${code}`,
                retryable: false,
              })
        return make(event)
      }),
    ),
  )
}
