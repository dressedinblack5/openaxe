/**
 * Codex runtime adapter.
 *
 * Implements `RuntimeAdapter` for the official Codex CLI:
 * - `checkAuth()` probes install + auth without reading credential contents.
 * - `stream()` spawns `codex exec --json` once per prompt and translates the
 *   output into `LLMEvent` via `./cli`.
 */
import { Effect, Stream } from "effect"
import { LLMEvent } from "@opencode-ai/llm"
import type { AuthStatus, ResolvedInstall, RuntimeAdapter, RuntimeExtension, RuntimeStreamInput } from "../types"
import { codexBinaryCandidates } from "./binary"
import { codexManager } from "../manager"
import { codexExec } from "./cli"
import { stageImages } from "../images"

export const CODEX_MODELS = [
  "gpt-5.6-sol",
  "gpt-5.6-terra",
  "gpt-5.6-luna",
  "gpt-5.5",
  "gpt-5.4",
  "gpt-5.4-mini",
] as const

// ponytail: fixed short timeout for auth probes; a hung CLI must not block the
// TUI badge. Upgrade to a cancellable fiber if real installs hang on Windows.
const PROBE_TIMEOUT_MS = 5000

/**
 * Check whether the Codex CLI is installed and authenticated, without reading
 * credential contents. Resolves ONE installation first so auth is probed on
 * the exact binary that version/status/stream will use. Any probe failure
 * yields "unknown" so the Extensions screen can degrade gracefully.
 */
function checkAuth(): Effect.Effect<AuthStatus, never> {
  return Effect.gen(function* () {
    const install = yield* resolveInstall()
    if (!install) return "unknown"
    const loginProbe = yield* CLIProbe.run(["login", "status"], [install.executable])
    if (loginProbe.status === "ok") return true
    return false
  })
}

/** Single resolution source: every operation uses this installation. */
function resolveInstall(): Effect.Effect<ResolvedInstall | null, never> {
  return codexManager.resolve()
}

/** Extract the short model id from a full "runtime:codex:<model>" id. */
function modelFromInput(model: string): string | undefined {
  const parts = model.split(":")
  return parts[2] ?? undefined
}

// ponytail: in-memory session->thread map. Lost on restart (next prompt starts
// fresh). RuntimeAdapter has no session-end hook, so the cap below with
// oldest-eviction is the only bound (no delete-cleanup to wire).
const MAX_THREADS = 100
const threadBySession = new Map<string, string>()

function rememberThread(sessionId: string, id: string): void {
  threadBySession.delete(sessionId)
  while (threadBySession.size >= MAX_THREADS) {
    const oldest = threadBySession.keys().next()
    if (oldest.done) break
    threadBySession.delete(oldest.value)
  }
  threadBySession.set(sessionId, id)
}

// ponytail: promise-chain gate per session — two concurrent streams for one
// sessionId must not read the same resume id before either updates it. The
// gate is held for the whole stream lifetime (released via Stream.ensuring)
// because live attempts update the resume map mid-stream via onThreadId.
const sessionTurns = new Map<string, Promise<void>>()

function acquireSessionTurn(sessionId: string | undefined): Promise<() => void> {
  if (!sessionId) return Promise.resolve(() => {})
  const previous = sessionTurns.get(sessionId)
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const entry = (previous ?? Promise.resolve()).catch(() => {}).then(() => gate)
  sessionTurns.set(sessionId, entry)
  return (previous ?? Promise.resolve())
    .catch(() => {})
    .then(() => () => {
      release()
      if (sessionTurns.get(sessionId) === entry) sessionTurns.delete(sessionId)
    })
}

function describeAttachment(attachment: RuntimeStreamInput["attachments"][number]): string {
  return attachment.filename ? `${attachment.filename} (${attachment.mime})` : attachment.mime
}

/**
 * Live attempt: streams codexExec output directly to the consumer. Used for
 * fresh threads and resume retries, where no resume-rejection decision can
 * follow, so nothing needs buffering.
 */
function liveAttempt(
  input: RuntimeStreamInput,
  executable: string,
  images: string[],
  threadId: string | undefined,
): Stream.Stream<LLMEvent, never> {
  const sessionId = input.sessionId
  return codexExec({
    cwd: input.cwd,
    model: modelFromInput(input.model),
    prompt: input.prompt,
    images,
    signal: input.signal,
    executable,
    ...(threadId ? { threadId } : {}),
    ...(sessionId
      ? {
          onThreadId: (id: string) => {
            rememberThread(sessionId, id)
          },
        }
      : {}),
  })
}

async function collectAttempt(
  input: RuntimeStreamInput,
  executable: string,
  images: string[],
  threadId: string | undefined,
): Promise<{ events: LLMEvent[]; sawThread: boolean }> {
  const sessionId = input.sessionId
  let sawThread = false
  const chunk = await Effect.runPromise(
    Effect.scoped(
      Stream.runCollect(
        codexExec({
          cwd: input.cwd,
          model: modelFromInput(input.model),
          prompt: input.prompt,
          images,
          signal: input.signal,
          executable,
          ...(threadId ? { threadId } : {}),
          ...(sessionId
            ? {
                onThreadId: (id: string) => {
                  sawThread = true
                  rememberThread(sessionId, id)
                },
              }
            : {}),
        }),
      ),
    ),
  )
  return { events: [...chunk], sawThread }
}

/**
 * A resume attempt failed when the CLI errored before establishing a thread
 * (no `thread.started`, no content) AND the error names the resume itself
 * (thread/session/resume/rollout wording, mirroring claude's
 * STALE_RESUME_PATTERN approach — stale wording varies across CLI versions).
 * Any other lone startup providerError (auth, binary, cwd) is genuine and
 * propagates as-is instead of triggering a silent double-execution.
 */
const STALE_RESUME_PATTERN = /thread|session|resume|rollout|unavailable/i

function staleResumeReason(event: LLMEvent): string | null {
  if (!LLMEvent.is.providerError(event)) return null
  const message = (event as unknown as { message?: unknown }).message
  return typeof message === "string" && STALE_RESUME_PATTERN.test(message) ? message : null
}

function isResumeRejected(events: ReadonlyArray<LLMEvent>, sawThread: boolean): boolean {
  if (sawThread) return false
  if (!events.some((event) => LLMEvent.is.providerError(event))) return false
  if (events.some((event) => !LLMEvent.is.providerError(event) && !LLMEvent.is.finish(event))) return false
  return events.some((event) => staleResumeReason(event) !== null)
}

function firstErrorMessage(events: ReadonlyArray<LLMEvent>): string {
  for (const event of events) {
    if (LLMEvent.is.providerError(event)) {
      const message = (event as unknown as { message?: unknown }).message
      if (typeof message === "string" && message) return message
    }
  }
  return "unknown error"
}

/**
 * Resume-aware attempt runner.
 *
 * Buffering tradeoff: a resume first-attempt is collected rather than
 * streamed live because rejection is only knowable at process exit (no
 * thread started + resume-worded error) and a rejected attempt must stay
 * invisible — on retry the consumer sees only the notice plus the retry's
 * events. Fresh attempts and retries stream live via codexExec.
 */
function runWithResume(input: RuntimeStreamInput, executable: string, images: string[]): Stream.Stream<LLMEvent, never> {
  const sessionId = input.sessionId
  const attempted = sessionId ? threadBySession.get(sessionId) : undefined
  if (!sessionId || !attempted) return liveAttempt(input, executable, images, undefined)
  return Stream.unwrap(
    Effect.promise(async () => {
      const first = await collectAttempt(input, executable, images, attempted)
      if (!isResumeRejected(first.events, first.sawThread)) return Stream.fromIterable(first.events)
      threadBySession.delete(sessionId)
      const reason = firstErrorMessage(first.events)
      const notice = LLMEvent.providerError({
        message: `Previous Codex thread ${attempted} unavailable (${reason}); started a new thread`,
        retryable: false,
      })
      return Stream.concat(Stream.make(notice), liveAttempt(input, executable, images, undefined))
    }),
  )
}

function stream(input: RuntimeStreamInput) {
  return Stream.unwrap(
    Effect.gen(function* () {
      const install = yield* resolveInstall()
      if (!install) {
        return Stream.make(LLMEvent.providerError({ message: "Codex CLI not found. Install: https://github.com/openai/codex", retryable: false }))
      }
      const staged = yield* Effect.promise(() => stageImages(input.attachments))
      if (staged.skipped > 0) {
        const dropped = (input.attachments ?? []).filter((a) => !a.mime.startsWith("image/")).map(describeAttachment)
        yield* Effect.logWarning(
          `codex: skipped ${staged.skipped} non-image attachment(s): ${dropped.join(", ") || "unidentified"}`,
        )
      }
      const cleanup = Effect.promise(() =>
        Promise.all(staged.created.map((file) => Bun.file(file).delete().catch(() => undefined))),
      )
      const releaseTurn = yield* Effect.promise(() => acquireSessionTurn(input.sessionId))
      return runWithResume(input, install.executable, staged.paths).pipe(
        Stream.ensuring(Effect.sync(() => releaseTurn())),
        Stream.ensuring(cleanup),
      )
    }),
  )
}

export const codexRuntime: RuntimeAdapter = {
  id: "codex",
  label: "Codex CLI",
  models: CODEX_MODELS as unknown as ReadonlyArray<string>,
  checkAuth,
  stream,
  binaries: () => codexBinaryCandidates(),
  resolveInstall,
  loginArgs: () => ["login"],
  logoutArgs: () => ["logout"],
}

export const codexRuntimeExtension: RuntimeExtension = {
  id: "codex",
  label: "Codex CLI",
  runtime: codexRuntime,
}

// Subprocess probe with a hard timeout; encodes the result without throwing.
// Probes an explicit executable list so callers pin ONE resolved install.
// Never reads credential files.
const CLIProbe = {
  run(args: string[], candidates: ReadonlyArray<string>): Effect.Effect<{ status: "ok" | "err" }, never> {
    return Effect.gen(function* () {
      const result = yield* rawProbe(args, candidates)
      return { status: result }
    })
  },
}

function rawProbe(args: string[], candidates: ReadonlyArray<string>): Effect.Effect<"ok" | "err", never> {
  return Effect.gen(function* () {
    const ok = yield* Effect.promise(() => import("@/util/process").then(({ run }) => probeRun(run, args, candidates)))
    return ok ? "ok" : "err"
  })
}

/** Run a probe against explicit candidates with a hard timeout; never throws. */
function probeRun(
  run: (cmd: string[], opts?: { nothrow?: boolean }) => Promise<{ code: number }>,
  args: string[],
  candidates: ReadonlyArray<string>,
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

export * as Codex from "."
