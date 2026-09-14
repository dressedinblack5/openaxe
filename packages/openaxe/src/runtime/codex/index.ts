/**
 * Codex runtime adapter.
 *
 * Implements `RuntimeAdapter` for the official Codex CLI:
 * - `checkAuth()` probes install + auth without reading credential contents.
 * - `stream()` spawns `codex exec --json` once per prompt and translates the
 *   output into `LLMEvent` via `./cli`.
 */
import { Effect, Stream } from "effect"
import path from "node:path"
import { tmpdir } from "node:os"
import { fileURLToPath } from "node:url"
import { LLMEvent } from "@opencode-ai/llm"
import type { AuthStatus, ResolvedInstall, RuntimeAdapter, RuntimeExtension, RuntimeStreamInput } from "../types"
import { codexBinaryCandidates } from "./binary"
import { codexManager } from "../manager"
import { codexExec } from "./cli"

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
// fresh), stale ids self-heal via not-found eviction below.
const threadBySession = new Map<string, string>()

function stream(input: RuntimeStreamInput) {
  return Stream.unwrap(
    Effect.gen(function* () {
      const install = yield* resolveInstall()
      if (!install) {
        return Stream.make(LLMEvent.providerError({ message: "Codex CLI not found. Install: https://github.com/openai/codex", retryable: false }))
      }
      const staged = yield* Effect.promise(() => stageImages(input.attachments))
      const sessionId = input.sessionId
      const threadId = sessionId ? threadBySession.get(sessionId) : undefined
      return codexExec({
        cwd: input.cwd,
        model: modelFromInput(input.model),
        prompt: input.prompt,
        images: staged.paths,
        signal: input.signal,
        executable: install.executable,
        ...(threadId ? { threadId } : {}),
        ...(sessionId
          ? {
              onThreadId: (id: string) => {
                threadBySession.set(sessionId, id)
              },
            }
          : {}),
      }).pipe(
        Stream.tap((event) => {
          if (sessionId && LLMEvent.is.providerError(event)) {
            const message = (event as unknown as { message?: unknown }).message
            if (typeof message === "string" && /not found|not loaded|no rollout/i.test(message)) {
              return Effect.sync(() => {
                threadBySession.delete(sessionId)
              })
            }
          }
          return Effect.void
        }),
        Stream.ensuring(Effect.promise(() => Promise.all(staged.created.map((file) => Bun.file(file).delete().catch(() => undefined))))),
      )
    }),
  )
}

async function stageImages(attachments: RuntimeStreamInput["attachments"]) {
  const paths: string[] = []
  const created: string[] = []
  for (const attachment of attachments) {
    if (!attachment.mime.startsWith("image/")) continue
    if (attachment.data instanceof URL && attachment.data.protocol === "file:") {
      paths.push(fileURLToPath(attachment.data))
      continue
    }
    const extension = path.extname(attachment.filename ?? "") || `.${attachment.mime.slice("image/".length)}`
    const file = path.join(tmpdir(), `openaxe-codex-${crypto.randomUUID()}${extension}`)
    if (attachment.data instanceof URL) continue
    if (typeof attachment.data === "string" && attachment.data.startsWith("data:") && attachment.data.indexOf(",") === -1) continue
    const data = typeof attachment.data === "string" && attachment.data.startsWith("data:")
      ? Buffer.from(attachment.data.slice(attachment.data.indexOf(",") + 1), "base64")
      : typeof attachment.data === "string"
        ? Buffer.from(attachment.data, "base64")
        : attachment.data
    await Bun.write(file, data)
    paths.push(file)
    created.push(file)
  }
  return { paths, created }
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
