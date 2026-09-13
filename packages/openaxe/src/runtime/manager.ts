import { Context, Effect, Layer } from "effect"
import type { ResolvedInstall } from "./types"
import { resolveCodex } from "./codex/binary"
import { codexManagedRoot } from "./codex/binary"
import { installCodex, type InstallError, type InstallResult } from "./codex/install"

// ponytail: Phase A is detection-only plumbing. Managers own installation
// identity on disk; adapters own execution/auth. No downloads, no writes,
// no network, no registry access in this phase.

/**
 * Read-only management state a manager can actually know in Phase A.
 * Future phases extend the unions (installing/updating/available) — Phase A
 * only ever produces the states below.
 */
export interface RuntimeManagementStatus {
  readonly installation: "missing" | "installed"
  readonly managed: boolean
  readonly managedVersion: string | null
  readonly update: "unknown"
}

export interface RuntimeManager {
  readonly id: string
  /** The ONE coherent installation every operation must use. */
  resolve(): Effect.Effect<ResolvedInstall | null, never>
  /** Management metadata (no auth — adapters own credentials). */
  managementStatus(): Effect.Effect<RuntimeManagementStatus, never>
  /**
   * Install a managed runtime (Phase B: codex only). Absent on legacy
   * managers. Filesystem owner — adapters never provision.
   */
  install?(input: { version?: string }): Effect.Effect<InstallResult, InstallError>
}

export interface ManagerDeps {
  readonly resolve: () => Promise<ResolvedInstall | null>
  readonly install?: (input: { version?: string }) => Promise<InstallResult>
}

/** Pure future path helper — defines the managed root without touching fs. */
export function managedRuntimeRoot(home: string, app = "openaxe"): string {
  // ponytail: strictly home-derived (no env reads) so managed installs are
  // deterministic and unit-testable; Global.Path keeps env overrides.
  if (process.platform === "win32") return `${home}\\AppData\\Roaming\\${app}\\runtimes`
  return `${home}/.local/share/${app}/runtimes`
}

export function makeManager(id: string, deps: ManagerDeps): RuntimeManager {
  const resolve = (): Effect.Effect<ResolvedInstall | null, never> =>
    Effect.promise(() => deps.resolve()).pipe(Effect.catch(() => Effect.succeed(null)))
  const managementStatus = (): Effect.Effect<RuntimeManagementStatus, never> =>
    resolve().pipe(
      Effect.map((install) =>
        install
          ? {
              installation: "installed",
              managed: install.source === "managed",
              managedVersion: install.source === "managed" ? install.version : null,
              update: "unknown",
            }
          : { installation: "missing", managed: false, managedVersion: null, update: "unknown" },
      ),
    )
  // ponytail: install stays optional — legacy managers simply lack it.
  return deps.install
    ? { id, resolve, managementStatus, install: (input) => Effect.promise(() => deps.install!(input)) }
    : { id, resolve, managementStatus }
}

// ponytail: single shared codex manager — the adapter's resolveInstall and
// the status service both delegate here, so version/auth/stream/status can
// never diverge. Backed by the verified resolver, unchanged.
export const codexManager: RuntimeManager = makeManager("codex", {
  resolve: () => resolveCodex(),
  install: (input) => installCodex({ root: codexManagedRoot() }, input.version),
})

export interface ManagerService {
  /** Manager for a runtime id, or null for legacy (unmanaged) runtimes. */
  readonly get: (id: string) => Effect.Effect<RuntimeManager | null, never>
}

export class RuntimeManagerService extends Context.Service<RuntimeManagerService, ManagerService>()(
  "@opencode/RuntimeManager",
) {}

const builtin = new Map<string, RuntimeManager>([[codexManager.id, codexManager]])

export const RuntimeManagerLayer = Layer.succeed(
  RuntimeManagerService,
  RuntimeManagerService.of({
    get: (id) => Effect.succeed(builtin.get(id) ?? null),
  }),
)

export * as RuntimeManager from "./manager"
