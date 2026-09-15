import { Cause, Context, Effect, Layer, Option } from "effect"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Config } from "@/config/config"
import { ConfigPermissionV1 } from "@opencode-ai/core/v1/config/permission"
import type { RuntimeAdapter, RuntimeDefinition, RuntimeExtension, RuntimeStreamInput } from "./types.js"
import { codexRuntimeExtension } from "./codex/index.js"
import { claudeRuntimeExtension } from "./claude/index.js"
import { RuntimeDuplicateError, RuntimeInvalidDefinitionError, RuntimeNotFoundError, RuntimePermissionDeniedError } from "./errors.js"
import { translateRuntimeStream } from "./event-translator.js"

function isRuntimeAllowed(permission: ConfigPermissionV1.Info | undefined, runtimeId: string): boolean {
  const rule = permission?.runtime
  if (rule === undefined) return false
  if (typeof rule === "string") return rule === "allow"
  // object form: { "*": "allow", "<id>": "allow", ... } — deny-by-default.
  // A specific entry for this runtime wins; otherwise the "*" wildcard applies.
  if (typeof rule === "object" && rule !== null) {
    const rec = rule as Record<string, string>
    const specific = rec[runtimeId]
    if (specific !== undefined) return specific === "allow"
    return rec["*"] === "allow"
  }
  return false
}

/**
 * In-memory registry of runtime extensions.
 * Phase 2: supports internal (Codex) + plugin-registered runtimes via RuntimeDefinition.
 * Duplicate / permission / invalid errors are typed expected errors (never defects).
 */
export interface Interface {
  /** Register an internal runtime extension. Typed duplicate error. */
  readonly register: (ext: RuntimeExtension) => Effect.Effect<void, RuntimeDuplicateError>
  /** Register a public plugin RuntimeDefinition (permission-gated + translated). */
  readonly registerDefinition: (def: RuntimeDefinition) => Effect.Effect<void, RuntimeDuplicateError | RuntimeInvalidDefinitionError | RuntimePermissionDeniedError>
  /** List all registered runtime extensions. */
  readonly list: () => Effect.Effect<ReadonlyArray<RuntimeExtension>>
  /** Get a runtime by id. Typed not-found error. */
  readonly get: (id: string) => Effect.Effect<RuntimeExtension, RuntimeNotFoundError>
}

export class RuntimeExtensionService extends Context.Service<RuntimeExtensionService, Interface>()("@opencode/RuntimeExtension") {}

// ponytail: MutableMap suffices — registry written during startup + plugin loads, read per prompt

function validateDefinition(def: RuntimeDefinition): Option.Option<RuntimeInvalidDefinitionError> {
  if (!def.id || !/^[a-z0-9][a-z0-9-]*$/.test(def.id)) return Option.some(new RuntimeInvalidDefinitionError({ message: `Invalid runtime id "${def.id}"`, reason: "id must match ^[a-z0-9][a-z0-9-]*$" }))
  if (!def.label?.trim()) return Option.some(new RuntimeInvalidDefinitionError({ message: `Runtime "${def.id}" missing label`, reason: "label required" }))
  if (!def.models || def.models.length === 0) return Option.some(new RuntimeInvalidDefinitionError({ message: `Runtime "${def.id}" must declare at least one model`, reason: "models required" }))
  if (typeof def.checkAuth !== "function") return Option.some(new RuntimeInvalidDefinitionError({ message: `Runtime "${def.id}" missing checkAuth`, reason: "checkAuth required" }))
  if (typeof def.stream !== "function") return Option.some(new RuntimeInvalidDefinitionError({ message: `Runtime "${def.id}" missing stream`, reason: "stream required" }))
  return Option.none()
}

/** One-line cause summary for warnings — keeps the failure reason grep-able in logs. */
export function causeText(cause: Cause.Cause<unknown>): string {
  try {
    const squashed = Cause.squash(cause)
    return squashed instanceof Error ? squashed.message : String(squashed)
  } catch {
    return String(cause)
  }
}

function wrapDefinition(def: RuntimeDefinition): RuntimeExtension {
  // ponytail: wrap Promise-based definitions into Effect Stream<LLMEvent>
  const adapter: RuntimeAdapter = {
    id: def.id,
    label: def.label,
    models: def.models,
    checkAuth: () =>
      Effect.gen(function* () {
        const res: unknown = yield* Effect.promise(() => Promise.resolve(def.checkAuth()))
        if (res === true || res === false || res === "unknown") return res as boolean | "unknown"
        yield* Effect.logWarning("runtime checkAuth returned unexpected value", { runtimeId: def.id, value: String(res) })
        return "unknown" as const
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning(`runtime checkAuth failed for "${def.id}": ${causeText(cause)}`, { runtimeId: def.id }).pipe(
            Effect.as("unknown" as const),
          ),
        ),
      ),
    stream: (input: RuntimeStreamInput) => {
      // host translates RuntimeEvent -> LLMEvent internally
      return translateRuntimeStream(def.stream(input))
    },
  }
  return { id: def.id, label: def.label, runtime: adapter }
}

const make = Layer.effect(
  RuntimeExtensionService,
  Effect.gen(function* () {
    const registry = new Map<string, RuntimeExtension>()
    registry.set(codexRuntimeExtension.id, codexRuntimeExtension)
registry.set(claudeRuntimeExtension.id, claudeRuntimeExtension)

    const register = (ext: RuntimeExtension): Effect.Effect<void, RuntimeDuplicateError> =>
      Effect.gen(function* () {
        if (registry.has(ext.id)) {
          return yield* new RuntimeDuplicateError({ message: `Runtime "${ext.id}" is already registered`, runtimeId: ext.id })
        }
        registry.set(ext.id, ext)
      })

    const registerDefinition = (def: RuntimeDefinition): Effect.Effect<void, RuntimeDuplicateError | RuntimeInvalidDefinitionError | RuntimePermissionDeniedError> =>
      Effect.gen(function* () {
        const invalid = validateDefinition(def)
        if (Option.isSome(invalid)) return yield* invalid.value

        // Real deny-by-default: require explicit `permission.runtime = allow` in config. Internal Codex bypasses (registry.set, not this path).
        const cfgOpt = yield* Effect.serviceOption(Config.Service)
        const permission = Option.isSome(cfgOpt) ? (yield* cfgOpt.value.get().pipe(Effect.map((c) => c.permission))) : undefined
        if (!isRuntimeAllowed(permission, def.id)) {
          return yield* new RuntimePermissionDeniedError({ message: `Runtime "${def.id}" denied: add "permission": { "runtime": "allow" } to config`, runtimeId: def.id })
        }
        if (registry.has(def.id)) {
          return yield* new RuntimeDuplicateError({ message: `Runtime "${def.id}" is already registered`, runtimeId: def.id })
        }
        const wrapped = wrapDefinition(def)
        registry.set(wrapped.id, wrapped)
      })

    const list = (): Effect.Effect<ReadonlyArray<RuntimeExtension>> => Effect.succeed(Array.from(registry.values()))

    const get = (id: string): Effect.Effect<RuntimeExtension, RuntimeNotFoundError> =>
      Effect.gen(function* () {
        const ext = registry.get(id)
        if (!ext) {
          return yield* new RuntimeNotFoundError({ message: `Runtime "${id}" not found`, runtimeId: id })
        }
        return ext
      })

    return RuntimeExtensionService.of({ register, registerDefinition, list, get })
  }),
)

/** Layer to provide the runtime extension service. */
export const RuntimeExtensionLayer = make

/** Layer node for composition with LayerNode.make in service dependency arrays. */
export const node = LayerNode.make(RuntimeExtensionLayer, [])
