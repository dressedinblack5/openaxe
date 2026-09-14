/**
 * Claude runtime adapter.
 *
 * Implements `RuntimeAdapter` via `claude --verbose --print --output-format stream-json`.
 * Stream follows the Codex pattern: Stream.scoped + acquireRelease + stop tree-kill.
 */
import { Effect, Stream } from "effect"
import { LLMEvent } from "@opencode-ai/llm"
import type { AuthStatus, RuntimeAdapter, RuntimeExtension, RuntimeStreamInput } from "../types"
import { claudeBinaryCandidates } from "./binary"
import { claudeExec } from "./cli"

export const CLAUDE_MODELS = ["claude-sonnet-4-6", "claude-opus-4-1", "claude-sonnet-3-5"] as const

const PROBE_TIMEOUT_MS = 5000

function modelFromInput(model: string): string | undefined {
  const prefix = "runtime:claude:"
  if (model.startsWith(prefix)) return model.slice(prefix.length) || undefined
  return model || undefined
}

function checkAuth(): Effect.Effect<AuthStatus, never> {
  return Effect.gen(function* () {
    const versionProbe = yield* CLIProbe.run(["--version"])
    if (versionProbe.status !== "ok") return "unknown"
    const loginProbe = yield* CLIProbe.run(["auth", "status"])
    if (loginProbe.status === "ok") return true
    return false
  })
}

// ponytail: in-memory OpenAxe-session->Claude-session map. Same semantics as codex.
const sessionByOpenAxeSession = new Map<string, string>()

function stream(input: RuntimeStreamInput) {
  const openAxeSessionId = input.sessionId
  const claudeSessionId = openAxeSessionId ? sessionByOpenAxeSession.get(openAxeSessionId) : undefined
  return claudeExec({
    cwd: input.cwd,
    model: modelFromInput(input.model),
    prompt: input.prompt,
    signal: input.signal,
    ...(claudeSessionId ? { sessionId: claudeSessionId } : {}),
    ...(openAxeSessionId
      ? {
          onSessionId: (id: string) => {
            sessionByOpenAxeSession.set(openAxeSessionId, id)
          },
        }
      : {}),
  }).pipe(
    Stream.tap((event) => {
      if (openAxeSessionId && LLMEvent.is.providerError(event)) {
        const message = (event as unknown as { message?: unknown }).message
        if (typeof message === "string" && /not found|not loaded|no session|no conversation/i.test(message)) {
          return Effect.sync(() => {
            sessionByOpenAxeSession.delete(openAxeSessionId)
          })
        }
      }
      return Effect.void
    }),
  )
}

export const claudeRuntime: RuntimeAdapter = {
  id: "claude",
  label: "Claude Code",
  models: CLAUDE_MODELS as unknown as ReadonlyArray<string>,
  checkAuth,
  stream,
  binaries: () => claudeBinaryCandidates(),
  loginArgs: () => ["auth", "login"],
  logoutArgs: () => ["auth", "logout"],
}

export const claudeRuntimeExtension: RuntimeExtension = {
  id: "claude",
  label: "Claude Code",
  runtime: claudeRuntime,
}

const CLIProbe = {
  run(args: string[]): Effect.Effect<{ status: "ok" | "err" }, never> {
    return Effect.gen(function* () {
      const result = yield* rawProbe(args)
      return { status: result }
    })
  },
}

function rawProbe(args: string[]): Effect.Effect<"ok" | "err", never> {
  return Effect.gen(function* () {
    const ok = yield* Effect.promise(() => import("@/util/process").then(({ run }) => probeRun(run, args)))
    return ok ? "ok" : "err"
  })
}

function probeRun(
  run: (cmd: string[], opts?: { nothrow?: boolean }) => Promise<{ code: number }>,
  args: string[],
): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false
    const finish = (v: boolean) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(v)
    }
    // eslint-disable-next-line prefer-const
    let timer: ReturnType<typeof setTimeout>
    timer = setTimeout(() => finish(false), PROBE_TIMEOUT_MS)
    const candidates = claudeBinaryCandidates()
    const tryNext = async (i: number): Promise<void> => {
      if (i >= candidates.length) {
        finish(false)
        return
      }
      try {
        const res = await run([candidates[i]!, ...args], { nothrow: true })
        if (res.code === 0) finish(true)
        else await tryNext(i + 1)
      } catch {
        await tryNext(i + 1)
      }
    }
    void tryNext(0).catch(() => finish(false))
  })
}

export * as Claude from "."
