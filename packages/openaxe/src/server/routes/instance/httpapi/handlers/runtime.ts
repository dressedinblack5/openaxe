import { context } from "@/effect/instance-state"
import { RuntimeExtensionService } from "@/runtime/extension"
import { RuntimeManagerService, RuntimeManagerLayer } from "@/runtime/manager"
import { RuntimeStatusService } from "@/runtime/status"
import type { RuntimeAdapter } from "@/runtime/types"
import { Provider } from "@/provider/provider"
import { Pty } from "@opencode-ai/core/pty"
import { LocationServiceMap } from "@opencode-ai/core/location-layer"
import { Location } from "@opencode-ai/core/location"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { Deferred, Effect, Layer } from "effect"
import { HttpApiBuilder } from "effect/unstable/httpapi"
import { InstanceHttpApi } from "../api"
import { RuntimeApiError, RuntimeBusyError } from "../groups/runtime"

// ponytail: login is TTY-gated (piped stdin hangs), so it runs the official
// CLI in an owned PTY and waits for exit. 5min covers browser/device flows.
const LOGIN_TIMEOUT = "5 minutes"
const PROBE_TIMEOUT_MS = 10_000

async function firstWorkingBinary(candidates: ReadonlyArray<string>): Promise<string | null> {
  const { run } = await import("@/util/process")
  for (const bin of candidates) {
    try {
      const res = await run([bin, "--version"], { nothrow: true, timeout: PROBE_TIMEOUT_MS })
      if (res.code === 0) return bin
    } catch {
      continue
    }
  }
  return null
}

// ponytail: login/logout must run on the SAME resolved install that
// version/auth/status/stream use — never an independent candidate scan.
async function resolvedExecutable(runtime: RuntimeAdapter): Promise<string | null> {
  try {
    const install = runtime.resolveInstall ? await Effect.runPromise(runtime.resolveInstall()) : null
    if (install) return install.executable
  } catch {
    // fall through to the legacy candidate scan
  }
  return firstWorkingBinary(runtime.binaries?.() ?? [])
}

export const runtimeHandlers = HttpApiBuilder.group(InstanceHttpApi, "runtime", (handlers) =>
  Effect.gen(function* () {
    const svc = yield* RuntimeStatusService
    const ext = yield* RuntimeExtensionService
    const managers = yield* RuntimeManagerService
    const provider = yield* Provider.Service
    const locations = yield* LocationServiceMap

    const pty = Effect.fnUntraced(function* <A, E, R>(effect: Effect.Effect<A, E, R>) {
      return yield* effect.pipe(
        Effect.provide(locations.get(Location.Ref.make({ directory: AbsolutePath.make((yield* context).directory) }))),
      )
    })

    const notFound = (id: string) => new RuntimeApiError({ message: `Runtime "${id}" not found`, runtimeId: id })

    const resolveAdapter = (id: string) =>
      ext.get(id).pipe(Effect.catchTag("RuntimeNotFoundError", () => notFound(id)))

    const refreshOne = (id: string) =>
      svc.refresh().pipe(
        Effect.flatMap((xs) => {
          const found = xs.find((x) => x.id === id)
          return found ? Effect.succeed(found) : svc.get(id)
        }),
      )

    const login = Effect.fn("RuntimeHttpApi.login")(function* (ctx: { params: { id: string } }) {
      const { id } = ctx.params
      const runtime: RuntimeAdapter = (yield* resolveAdapter(id)).runtime
      const args = runtime.loginArgs?.() ?? null
      if (!args) return yield* new RuntimeApiError({ message: `Login not supported for runtime "${id}"`, runtimeId: id })
      const bin = yield* Effect.promise(() => resolvedExecutable(runtime))
      if (!bin) return yield* new RuntimeApiError({ message: `${runtime.label} is not installed`, runtimeId: id })

      const tail = { text: "" }
      const done = yield* Deferred.make<number>()
      const info = yield* pty(
        Pty.Service.use((service) => service.create({ command: bin, args: [...args], title: `Login ${runtime.label}` })),
      )
      const runLogin = Effect.gen(function* () {
        const attachment = yield* pty(
          Pty.Service.use((service) =>
            service.attach(info.id, {
              onData: (chunk) => {
                tail.text = (tail.text + chunk).slice(-2000)
              },
              onEnd: (event) => {
                Effect.runFork(Deferred.succeed(done, event.exitCode ?? -1))
              },
            }),
          ),
        ).pipe(Effect.catchTag("Pty.ExitedError", () => Effect.succeed(null)))
        // ponytail: process may already have exited before attach — then just re-probe auth
        if (!attachment) return -1
        attachment.activate()
        return yield* Deferred.await(done).pipe(
          Effect.timeout(LOGIN_TIMEOUT),
          Effect.catchTag("TimeoutError", () => Effect.succeed(null as number | null)),
        )
      }).pipe(
        Effect.ensuring(pty(Pty.Service.use((service) => service.remove(info.id))).pipe(Effect.ignore)),
      )
      const code = yield* runLogin
      if (code === null) {
        return { ok: false, message: "Login timed out after 5 minutes. If you completed it in the browser, press Refresh." }
      }
      const status = yield* refreshOne(id).pipe(Effect.catch(() => svc.get(id)))
      if (status.authenticated === true) return { ok: true, message: `Logged in to ${runtime.label}` }
      const detail = tail.text.replace(/\s+/g, " ").trim().slice(-300)
      return { ok: false, message: detail ? `Login did not complete: ${detail}` : `Login exited (code ${code}) but ${runtime.label} is not authenticated.` }
    })

    const logout = Effect.fn("RuntimeHttpApi.logout")(function* (ctx: { params: { id: string } }) {      const { id } = ctx.params
      const runtime: RuntimeAdapter = (yield* resolveAdapter(id)).runtime
      const args = runtime.logoutArgs?.() ?? null
      if (!args) return yield* new RuntimeApiError({ message: `Logout not supported for runtime "${id}"`, runtimeId: id })
      const bin = yield* Effect.promise(() => resolvedExecutable(runtime))
      if (!bin) return yield* new RuntimeApiError({ message: `${runtime.label} is not installed`, runtimeId: id })
      const { run } = yield* Effect.promise(() => import("@/util/process"))
      const res = yield* Effect.promise(() => run([bin, ...args], { nothrow: true, timeout: 30_000 }))
      const status = yield* refreshOne(id).pipe(Effect.catch(() => svc.get(id)))
      if (res.code === 0 && status.authenticated !== true) return { ok: true, message: `Logged out of ${runtime.label}` }
      const detail = res.stderr.toString().trim().slice(-300)
      return { ok: false, message: detail ? `Logout failed: ${detail}` : `Logout exited with code ${res.code}.` }
    })

    // ponytail: managed install only — no downloads happen unless the user
    // explicitly posts here. Busy (Flock-held) maps to 409, everything else
    // to safe 400 messages (InstallError messages are safe by construction).
    const install = Effect.fn("RuntimeHttpApi.install")(function* (ctx: {
      params: { id: string }
      payload: { version?: string }
    }) {
      const { id } = ctx.params
      const manager = yield* managers.get(id)
      if (!manager?.install) {
        return yield* new RuntimeApiError({ message: `Install not supported for runtime "${id}"`, runtimeId: id })
      }
      const res = yield* manager.install({ version: ctx.payload.version }).pipe(
        Effect.catch((err) => {
          const kind = (err as { kind?: string }).kind
          if (kind === "busy") return new RuntimeBusyError({ message: "Installation already in progress", runtimeId: id })
          const message = err instanceof Error && err.message ? err.message : "Installation failed"
          return new RuntimeApiError({ message, runtimeId: id })
        }),
      )
      return { ok: true as const, runtimeId: id, version: res.version }
    })

    return handlers
      .handle("list", () => svc.list())
      .handle("get", (ctx) => svc.get(ctx.params.id))
      .handle("refresh", (ctx) =>
        provider.refreshRuntimeCatalog().pipe(
          Effect.flatMap(() => svc.refresh()),
          Effect.flatMap((xs) => {
            const found = xs.find((x) => x.id === ctx.params.id)
            return found ? Effect.succeed(found) : svc.get(ctx.params.id)
          }),
        ),
      )
      .handle("login", login)
      .handle("logout", logout)
      .handle("install", install)
  }),
).pipe(Layer.provide(LocationServiceMap.layer), Layer.provide(RuntimeManagerLayer))
