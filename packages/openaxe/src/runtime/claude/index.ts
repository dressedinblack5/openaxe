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
import { stageImages } from "../images"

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
    if (versionProbe.status !== "ok") {
      yield* Effect.sync(() => console.warn(`[claude] version probe failed: ${versionProbe.cause}`))
      return "unknown"
    }
    const loginProbe = yield* CLIProbe.run(["auth", "status"])
    if (loginProbe.status === "ok") return true
    yield* Effect.sync(() => console.warn(`[claude] auth probe failed: ${loginProbe.cause}`))
    return false
  })
}

// ponytail: in-memory OpenAxe-session->Claude-session map. Lost on restart
// (next prompt starts fresh), stale ids self-heal via eviction + fresh retry.
const MAX_SESSION_ENTRIES = 200
const sessionByOpenAxeSession = new Map<string, string>()
export const _claudeSessionMap = sessionByOpenAxeSession

function rememberSession(openAxeSessionId: string, claudeSessionId: string): void {
  if (!sessionByOpenAxeSession.has(openAxeSessionId) && sessionByOpenAxeSession.size >= MAX_SESSION_ENTRIES) {
    const oldest = sessionByOpenAxeSession.keys().next()
    if (!oldest.done) sessionByOpenAxeSession.delete(oldest.value)
  }
  sessionByOpenAxeSession.set(openAxeSessionId, claudeSessionId)
}

// Stale-resume wording varies across CLI versions — match broadly so a dead
// session id always self-heals instead of failing every subsequent prompt.
const STALE_RESUME_PATTERN =
  /not found|not loaded|no session|no conversation|no such|unknown session|invalid session|session .*unavailable|expired|does not exist|doesn't exist|could not (find|resume|load)|couldn't find|failed to resume/i

function staleResumeReason(event: LLMEvent): string | null {
  if (!LLMEvent.is.providerError(event)) return null
  const message = (event as unknown as { message?: unknown }).message
  return typeof message === "string" && STALE_RESUME_PATTERN.test(message) ? message : null
}

// Per-session promise chain so concurrent streams for one OpenAxe session
// resume in order instead of racing on the session map.
const sessionChains = new Map<string, Promise<void>>()

// The release gate is created up front (before waiting on the previous
// holder) and is idempotent, so fiber interruption at any point releases the
// slot instead of stranding sessionChains with a never-resolving promise.
// An interrupted waiter auto-releases when its turn arrives, preserving order
// for later acquirers.
function acquireSessionSlot(sessionId: string): Effect.Effect<() => void> {
  return Effect.callback<() => void>((resume, signal) => {
    const prev = sessionChains.get(sessionId) ?? Promise.resolve()
    let releaseCurrent!: () => void
    const current = new Promise<void>((resolve) => {
      releaseCurrent = resolve
    })
    sessionChains.set(sessionId, current)
    let done = false
    let settled = false
    let abandoned = false
    const release = () => {
      if (done) return
      done = true
      if (sessionChains.get(sessionId) === current) sessionChains.delete(sessionId)
      releaseCurrent()
    }
    const onPrevSettled = () => {
      settled = true
      // Waiter gone: unblock the chain now that our turn arrived.
      if (abandoned || signal.aborted) release()
      else resume(Effect.succeed(release))
    }
    void prev.then(onPrevSettled, onPrevSettled)
    signal.addEventListener(
      "abort",
      () => {
        // Still queued: defer release until our turn (preserves order).
        // Already holding: release now, the fiber is gone (idempotent).
        if (settled) release()
        else abandoned = true
      },
      { once: true },
    )
  })
}

export const _acquireSessionSlot = acquireSessionSlot

function stream(input: RuntimeStreamInput) {
  return Stream.unwrap(
    Effect.gen(function* () {
      const staged = yield* Effect.promise(() => stageImages(input.attachments))
      if (staged.skipped > 0) {
        yield* Effect.sync(() => console.warn(`[claude] skipped ${staged.skipped} unsupported attachment(s)`))
      }
      const cleanup = Effect.promise(() =>
        Promise.all(staged.created.map((file) => Bun.file(file).delete().catch(() => undefined))).then(() => undefined),
      )
      if ((input.attachments?.length ?? 0) > 0) {
        yield* cleanup
        return Stream.make(
          LLMEvent.providerError({
            message: `Images are not supported on the Claude runtime (claude --print offers no image input); ${input.attachments.length} attachment(s) were not sent.`,
            retryable: false,
          }),
        )
      }
      const openAxeSessionId = input.sessionId
      const runOnce = (sessionId: string | undefined) =>
        claudeExec({
          cwd: input.cwd,
          model: modelFromInput(input.model),
          prompt: input.prompt,
          images: staged.paths,
          signal: input.signal,
          ...(sessionId ? { sessionId } : {}),
          ...(openAxeSessionId
            ? {
                onSessionId: (id: string) => {
                  rememberSession(openAxeSessionId, id)
                },
              }
            : {}),
        })
      if (!openAxeSessionId) return runOnce(undefined).pipe(Stream.ensuring(cleanup))
      const release = yield* acquireSessionSlot(openAxeSessionId)
      const resumeId = sessionByOpenAxeSession.get(openAxeSessionId)
      if (!resumeId) return runOnce(undefined).pipe(Stream.ensuring(cleanup.pipe(Effect.andThen(Effect.sync(release)))))
      return yield* Effect.gen(function* () {
        const first = yield* Effect.promise(() => Effect.runPromise(Effect.scoped(Stream.runCollect(runOnce(resumeId)))))
        const staleReason = [...first].map(staleResumeReason).find((reason) => reason !== null) ?? null
        if (!staleReason) {
          yield* cleanup
          yield* Effect.sync(release)
          return Stream.fromIterable(first)
        }
        sessionByOpenAxeSession.delete(openAxeSessionId)
        const fresh = yield* Effect.promise(() => Effect.runPromise(Effect.scoped(Stream.runCollect(runOnce(undefined)))))
        yield* cleanup
        yield* Effect.sync(release)
        return Stream.concat(
          Stream.make(
            LLMEvent.providerError({
              message: `Previous Claude session ${resumeId} unavailable (${staleReason}); started a new session`,
              retryable: false,
            }),
          ),
          Stream.fromIterable(fresh),
        )
      }).pipe(
        // Backstop for interruption mid-collect: the explicit releases above
        // are skipped, so release here (idempotent, a success-path no-op).
        Effect.ensuring(Effect.sync(release)),
      )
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
  run(args: string[]): Effect.Effect<{ status: "ok" | "err"; cause: string }, never> {
    return Effect.gen(function* () {
      const result = yield* rawProbe(args)
      return result
    })
  },
}

function rawProbe(args: string[]): Effect.Effect<{ status: "ok" | "err"; cause: string }, never> {
  return Effect.gen(function* () {
    const probed = yield* Effect.promise(() => import("@/util/process").then(({ run }) => probeRun(run, args)))
    return probed
  })
}

function probeRun(
  run: (cmd: string[], opts?: { nothrow?: boolean }) => Promise<{ code: number }>,
  args: string[],
): Promise<{ status: "ok" | "err"; cause: string }> {
  return new Promise((resolve) => {
    let settled = false
    const finish = (v: { status: "ok" | "err"; cause: string }) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(v)
    }
    // eslint-disable-next-line prefer-const
    let timer: ReturnType<typeof setTimeout>
    const causes: string[] = []
    const timedOut = () =>
      finish({ status: "err", cause: `probe timed out after ${PROBE_TIMEOUT_MS}ms${causes.length ? `: ${causes.join("; ")}` : ""}` })
    timer = setTimeout(timedOut, PROBE_TIMEOUT_MS)
    const candidates = claudeBinaryCandidates()
    const tryNext = async (i: number): Promise<void> => {
      if (i >= candidates.length) {
        finish({ status: "err", cause: causes.join("; ") || "no claude binary candidates" })
        return
      }
      try {
        const res = await run([candidates[i]!, ...args], { nothrow: true })
        if (res.code === 0) finish({ status: "ok", cause: "" })
        else {
          causes.push(`${candidates[i]} exited with code ${res.code}`)
          await tryNext(i + 1)
        }
      } catch (err) {
        causes.push(`${candidates[i]}: ${err instanceof Error ? err.message : String(err)}`)
        await tryNext(i + 1)
      }
    }
    void tryNext(0).catch((err) => finish({ status: "err", cause: err instanceof Error ? err.message : String(err) }))
  })
}

export * as Claude from "."
