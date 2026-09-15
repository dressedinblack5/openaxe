/**
 * Claude CLI process boundary — mirrors src/runtime/codex/cli.ts.
 *
 * Runs `claude --verbose --print --output-format stream-json -p <prompt> --model <model>`
 * spawn-per-prompt and streams parsed + translated output as LLMEvent.
 */
import { spawn, stop, type Child } from "@/util/process"
import type { Stream } from "effect/Stream"
import { Effect } from "effect"
import { concat, flatMap, fromIterable, make, scoped, tap, unwrap } from "effect/Stream"
import { LLMEvent } from "@opencode-ai/llm"
import { claudeBinaryCandidates, isClaudeBinaryNotFoundError } from "./binary"
import { jsonlFrames } from "../codex/jsonl"
import { createClaudeTranslator } from "./translate"

export interface ClaudeExecOptions {
  readonly cwd: string
  readonly model?: string
  readonly prompt: string
  /**
   * Staged image paths. Verified against `claude --help`: print/stream-json
   * mode offers no image input, so a non-empty list emits a providerError
   * without spawning rather than silently dropping the attachments.
   */
  readonly images?: ReadonlyArray<string>
  readonly signal?: AbortSignal
  readonly spawner?: (cmd: string[], opts: Parameters<typeof spawn>[1]) => Child
  /**
   * Claude session to resume (`--resume <id>`). Absent preserves the legacy
   * fresh-session behavior.
   */
  readonly sessionId?: string
  /** Called once per stream with the session id from `system/init` or `result`. */
  readonly onSessionId?: (id: string) => void
}

function claudeArgs(options: ClaudeExecOptions): string[] {
  const args = ["--verbose", "--print", "--output-format", "stream-json", "--include-partial-messages"]
  if (options.sessionId) args.push("--resume", options.sessionId)
  args.push("-p", options.prompt)
  if (options.model) args.push("--model", options.model)
  return args
}

/** Session id from a `system/init` or `result` frame (top-level `session_id`). */
function sessionIdOf(frame: Record<string, unknown> | null): string | null {
  if (!frame || (frame.type !== "system" && frame.type !== "result")) return null
  return typeof frame.session_id === "string" && frame.session_id ? frame.session_id : null
}

function spawnWithCandidates(
  args: string[],
  opts: Parameters<typeof spawn>[1],
  spawner: (cmd: string[], o: Parameters<typeof spawn>[1]) => Child,
): Child {
  const candidates = claudeBinaryCandidates()
  let lastErr: unknown = undefined
  for (const bin of candidates) {
    try {
      const child = spawner([bin, ...args], opts)
      // @/util/process returns child with stdout===null when Bun fails to spawn (no throw) — treat as not-found and try next candidate
      if (!child.stdout) {
        const err = new Error(`ENOENT: ${bin}`)
        if (!isClaudeBinaryNotFoundError(err)) throw err
        lastErr = err
        continue
      }
      return child
    } catch (err) {
      if (!isClaudeBinaryNotFoundError(err)) throw err
      lastErr = err
    }
  }
  return spawnFailed(lastErr ?? new Error("claude: not found"))
}

function spawnFailed(err: unknown): Child {
  Effect.runSync(Effect.logError("claude spawn failed", { error: err }))
  return { spawnError: err as Error } as unknown as Child
}

export function claudeExec(options: ClaudeExecOptions): Stream<LLMEvent, never> {
  if ((options.images?.length ?? 0) > 0) {
    return make(
      LLMEvent.providerError({
        message: `Images are not supported on the Claude runtime (claude --print offers no image input); ${options.images!.length} image attachment(s) were not sent.`,
        retryable: false,
      }),
    )
  }
  return scoped(
    unwrap(
      Effect.gen(function* () {
        const child = yield* Effect.acquireRelease(
          Effect.sync(() => {
            const args = claudeArgs(options)
            const opts = { cwd: options.cwd, stdout: "pipe" as const, stderr: "pipe" as const, abort: options.signal }
            if (options.spawner) {
              try {
                return options.spawner(["claude", ...args], opts)
              } catch (err) {
                return spawnFailed(err)
              }
            }
            try {
              return spawnWithCandidates(args, opts, spawn)
            } catch (err) {
              return spawnFailed(err)
            }
          }),
          (child) => Effect.promise(() => stop(child)),
        )

        if (!child.stdout) {
          return make(LLMEvent.providerError({ message: spawnErrorMessage(child), retryable: false }))
        }

        const stderrChunks: string[] = []
        if (child.stderr) {
          child.stderr.setEncoding("utf8")
          child.stderr.on("data", (chunk: string) => stderrChunks.push(chunk))
        }

        // One translator per spawned process so concurrent streams never
        // share text/tool id counters or open-text tracking.
        const translator = createClaudeTranslator()

        return jsonlFrames(child.stdout).pipe(
          tap((frame) => {
            const id = sessionIdOf(frame)
            return id && options.onSessionId ? Effect.sync(() => options.onSessionId!(id)) : Effect.void
          }),
          flatMap((frame) => fromIterable(frame === null ? [] : (translator.translate(frame) ?? []))),
          concat(terminalEvents(child, stderrChunks, options.signal)),
        )
      }),
    ),
  )
}

function spawnErrorMessage(child: Child): string {
  const placeholder = child as unknown as { spawnError?: NodeJS.ErrnoException }
  const err = placeholder.spawnError
  if (!err) return "claude: process failed to start (is the Claude CLI installed?)"
  const suffix = [err.code, err.errno].filter((v) => v !== undefined).map(String).join(" ")
  return suffix ? `${err.message} (${suffix})` : err.message
}

function terminalEvents(child: Child, stderrChunks: string[], signal?: AbortSignal): Stream<LLMEvent, never> {
  return scoped(
    unwrap(
      Effect.gen(function* () {
        // ponytail: abort wins over the exit code and is checked BEFORE
        // waiting on the child (fast cancel) and AGAIN after it exits, so an
        // abort that races with a clean exit still reports cancel.
        // Match Codex: finish on 0, providerError on non-zero, other on abort.
        if (signal?.aborted) {
          return make(LLMEvent.finish({ reason: "other" }))
        }
        const code = yield* Effect.promise(() => child.exited.catch(() => 1))
        if (signal?.aborted) {
          return make(LLMEvent.finish({ reason: "other" }))
        }
        const stderr = stderrChunks.join("").trim()
        // If we already emitted a providerError from a result frame, still emit finish?
        const event: LLMEvent =
          code === 0
            ? (() => {
                // Close any open partial text before finishing
                // translate module tracks partial — emit close via side-effect frame?
                // Instead, just finish; textEnd already emitted on content_block_stop.
                return LLMEvent.finish({ reason: "stop" })
              })()
            : LLMEvent.providerError({
                message: stderr ? `claude exited with code ${code}: ${stderr}` : `claude exited with code ${code}`,
                retryable: false,
              })
        return make(event)
      }),
    ),
  )
}
