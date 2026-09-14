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
import { translateClaudeFrame } from "./translate"

export interface ClaudeExecOptions {
  readonly cwd: string
  readonly model?: string
  readonly prompt: string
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

function eventsForFrame(frame: Record<string, unknown> | null): ReadonlyArray<LLMEvent> {
  if (frame === null) return []
  return translateClaudeFrame(frame) ?? []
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
  return { spawnError: (lastErr as Error) ?? new Error("claude: not found") } as unknown as Child
}

export function claudeExec(options: ClaudeExecOptions): Stream<LLMEvent, never> {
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

        if (!child.stdout) {
          return make(LLMEvent.providerError({ message: spawnErrorMessage(child), retryable: false }))
        }

        const stderrChunks: string[] = []
        if (child.stderr) {
          child.stderr.setEncoding("utf8")
          child.stderr.on("data", (chunk: string) => stderrChunks.push(chunk))
        }

        return jsonlFrames(child.stdout).pipe(
          tap((frame) => {
            const id = sessionIdOf(frame)
            return id && options.onSessionId ? Effect.sync(() => options.onSessionId!(id)) : Effect.void
          }),
          flatMap((frame) => fromIterable(eventsForFrame(frame))),
          concat(terminalEvents(child, stderrChunks, options.signal)),
        )
      }),
    ),
  )
}

function spawnErrorMessage(child: Child): string {
  const placeholder = child as unknown as { spawnError?: Error }
  return placeholder.spawnError?.message ?? "claude: process failed to start (is the Claude CLI installed?)"
}

function terminalEvents(child: Child, stderrChunks: string[], signal?: AbortSignal): Stream<LLMEvent, never> {
  return scoped(
    unwrap(
      Effect.gen(function* () {
        const code = yield* Effect.promise(() => child.exited.catch(() => 1))
        const stderr = stderrChunks.join("").trim()
        // If we already emitted a providerError from a result frame, still emit finish?
        // Match Codex: finish on 0, providerError on non-zero, unknown on abort.
        const event: LLMEvent = signal?.aborted
          ? LLMEvent.finish({ reason: "unknown" })
          : code === 0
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
