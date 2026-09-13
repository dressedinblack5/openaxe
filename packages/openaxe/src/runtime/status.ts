import { Context, Effect, Layer } from "effect"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { RuntimeExtensionService, node as runtimeExtNode } from "./extension.js"
import { RuntimeManagerService, RuntimeManagerLayer, type RuntimeManagementStatus } from "./manager.js"

export interface RuntimeStatus {
  readonly id: string
  readonly label: string
  readonly installed: boolean
  readonly version: string | null
  readonly authenticated: boolean | "unknown"
  readonly health: "ok" | "not_installed" | "not_authenticated" | "incomplete" | "unknown"
  /** Safe reason when health is incomplete (e.g. "Missing codex-code-mode-host.exe"). */
  readonly healthDetail: string | null
  /** Phase A management dimensions (read-only; update/install arrive later). */
  readonly management: RuntimeManagementStatus
  readonly models: ReadonlyArray<string>
  readonly loginSupported: boolean
  readonly installHint: string | null
}

export interface Interface {
  readonly list: () => Effect.Effect<ReadonlyArray<RuntimeStatus>>
  readonly get: (id: string) => Effect.Effect<RuntimeStatus, Error>
  readonly refresh: () => Effect.Effect<ReadonlyArray<RuntimeStatus>>
}

export class RuntimeStatusService extends Context.Service<RuntimeStatusService, Interface>()("@opencode/RuntimeStatus") {}

// ponytail: best-effort version probe — never throws, 1s timeout via run already handles nothrow
async function probeVersion(candidates: ReadonlyArray<string>): Promise<string | null> {
  for (const bin of candidates) {
    try {
      const { run } = await import("@/util/process")
      const res = await (run as unknown as (cmd: string[], opts: { nothrow: true; timeout?: number }) => Promise<{ code: number; stdout: Buffer }>)(
        [bin, "--version"],
        { nothrow: true, timeout: 2_000 } as never,
      )
      if (res.code === 0) {
        const version = parseVersion(res.stdout.toString())
        if (version) return version
      }
    } catch {
      continue
    }
  }
  return null
}

// ponytail: first semver token on the first line — covers
// "codex-cli 0.153.0" and "2.1.175 (Claude Code)" without per-CLI parsers
function parseVersion(raw: string): string | null {
  const first = raw.trim().split("\n")[0]?.trim() ?? ""
  if (!first) return null
  return /(\d+\.\d+\.\d+)/.exec(first)?.[1] ?? first
}

export function healthOf(
  installed: boolean,
  authenticated: boolean | "unknown",
  complete: boolean,
): RuntimeStatus["health"] {
  if (!installed) return "not_installed"
  // ponytail: incomplete install dominates auth — tools are broken even
  // when logged in, so never report Healthy on version-probe alone.
  if (!complete) return "incomplete"
  if (authenticated === false) return "not_authenticated"
  if (authenticated === "unknown") return "unknown"
  return "ok"
}

// ponytail: hint only surfaces when the runtime is missing (caller gates on installed)
function installHintFor(id: string): string | null {
  if (id === "codex") return "Install Codex CLI: https://github.com/openai/codex"
  if (id === "claude") return "Install Claude Code: https://docs.anthropic.com/en/docs/claude-code"
  return null
}

const make = Layer.effect(
  RuntimeStatusService,
  Effect.gen(function* () {
    const ext = yield* RuntimeExtensionService
    const managers = yield* RuntimeManagerService

    const legacyManagement = (installed: boolean): RuntimeManagementStatus =>
      installed
        ? { installation: "installed", managed: false, managedVersion: null, update: "unknown" }
        : { installation: "missing", managed: false, managedVersion: null, update: "unknown" }

    const build = (extList: ReadonlyArray<import("./types.js").RuntimeExtension>): Effect.Effect<ReadonlyArray<RuntimeStatus>> =>
      Effect.gen(function* () {
        const statuses = yield* Effect.forEach(extList, (e) =>
          Effect.gen(function* () {
            // ponytail: managers report ONE coherent install; legacy adapters
            // keep the first-versionable-binary probe. Auth always comes from
            // the adapter — managers never touch credentials.
            const manager = yield* managers.get(e.id)
            const resolved = yield* (manager?.resolve() ?? e.runtime.resolveInstall?.() ?? Effect.succeed(null)).pipe(
              Effect.catch(() => Effect.succeed(null)),
            )
            const version =
              resolved?.version ??
              (yield* Effect.promise(() => probeVersion(e.runtime.binaries?.() ?? [])).pipe(
                Effect.catch(() => Effect.succeed(null as string | null)),
              ))
            const installed = version !== null
            const complete = resolved ? resolved.complete : true
            const healthDetail = resolved && !resolved.complete ? resolved.reason : null
            const management =
              (manager && (yield* manager.managementStatus().pipe(Effect.catch(() => Effect.succeed(null))))) ??
              legacyManagement(installed)
            const authenticated = yield* e.runtime.checkAuth().pipe(Effect.catch(() => Effect.succeed("unknown" as const)))
            const auth = authenticated as boolean | "unknown"
            return {
              id: e.id,
              label: e.label,
              installed,
              version,
              authenticated: auth,
              health: healthOf(installed, auth, complete),
              healthDetail,
              management,
              models: [...e.runtime.models],
              loginSupported: (e.runtime.loginArgs?.() ?? null) !== null,
              installHint: installed ? null : installHintFor(e.id),
            } satisfies RuntimeStatus
          }),
        )
        return statuses
      })

    return RuntimeStatusService.of({
      list: () => Effect.gen(function* () { const xs = yield* ext.list(); return yield* build(xs) }),
      get: (id) =>
        Effect.gen(function* () {
          const r = yield* ext.get(id)
          const xs = yield* build([r])
          return xs[0]!
        }).pipe(Effect.mapError((e) => (e instanceof Error ? e : new Error(String(e))))),
      refresh: () => Effect.gen(function* () { const xs = yield* ext.list(); return yield* build(xs) }),
    })
  }),
).pipe(Layer.provide(RuntimeManagerLayer))

export const RuntimeStatusLayer = make
export const node = LayerNode.make(RuntimeStatusLayer, [runtimeExtNode])

export * as RuntimeStatus from "./status"
