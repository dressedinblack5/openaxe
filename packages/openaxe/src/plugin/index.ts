import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import type {
  Hooks,
  PluginInput,
  Plugin as PluginInstance,
  PluginModule,
  ToolDefinition,
  WorkspaceAdapter as PluginWorkspaceAdapter,
} from "@opencode-ai/plugin"
import { Config } from "@/config/config"
import { createOpencodeClient } from "@opencode-ai/sdk"
import type { Event } from "@opencode-ai/sdk"
import { ServerAuth } from "@/server/auth"
import { CodexAuthPlugin } from "./openai/codex"
import { Session } from "@/session/session"
import { EventError } from "@/session/event-error"
import { CopilotAuthPlugin } from "./github-copilot/copilot"
import { gitlabAuthPlugin } from "opencode-gitlab-auth"
import { PoeAuthPlugin } from "opencode-poe-auth"
import { CloudflareAIGatewayAuthPlugin, CloudflareWorkersAuthPlugin } from "./cloudflare"
import { AzureAuthPlugin } from "./azure"
import { DigitalOceanAuthPlugin } from "./digitalocean"
import { XaiAuthPlugin } from "./xai"
import { PiiGatePlugin } from "./pii-gate"
import { SnowflakeCortexAuthPlugin } from "./snowflake-cortex"
import { OpencodeAuthPlugin } from "./opencode-auth"
import { Effect, Layer, Context } from "effect"
import { HttpRouter } from "effect/unstable/http"
import { EffectBridge } from "@/effect/bridge"
import { InstanceState } from "@/effect/instance-state"
import { errorMessage } from "@/util/error"
import { ConfigPlugin } from "@/config/plugin"
import { PluginLoader } from "./loader"
import { PluginEnabled } from "./enabled"
import { parsePluginSpecifier, pluginSource, readPluginId, readV1Plugin, resolvePluginId, resolveToolsEntrypoint, isRecord } from "./shared"
import { registerAdapter } from "@/control-plane/adapters"
import type { WorkspaceAdapter } from "@/control-plane/types"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { EventV2Bridge } from "@/event-v2-bridge"
import { PluginEvent, PluginID } from "@opencode-ai/schema/plugin"
import { InstallationChannel } from "@opencode-ai/core/installation/version"

type State = {
  hooks: Hooks[]
  hookMap: Map<string, Function[]>
  deferredExternal: Effect.Effect<void>
  externalFiles: Effect.Effect<void>
  // Frozen internal-only snapshot for fast-path consumers (e.g. Provider
  // init) that must not await external plugin loading.
  internal: Hooks[]
  fileHooks: Hooks[]
}

// Hook names that follow the (input, output) => Promise<void> trigger pattern
type TriggerName = {
  [K in keyof Hooks]-?: NonNullable<Hooks[K]> extends (input: any, output: any) => Promise<void> ? K : never
}[keyof Hooks]

export interface Interface {
  readonly trigger: <Name extends TriggerName, Output = Parameters<Required<Hooks>[Name]>[1]>(
    name: Name,
    input: unknown,
    output: Output,
  ) => Effect.Effect<Output>
  readonly list: () => Effect.Effect<Hooks[]>
  readonly listFast: () => Effect.Effect<Hooks[]>
  readonly init: () => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Plugin") {}

export function experimentalWebSocketsEnabled(input: { enabled: boolean; channel?: string }) {
  return input.enabled || ["local", "dev", "beta"].includes(input.channel ?? InstallationChannel)
}

// Built-in plugins that are directly imported (not installed from npm)
function internalPlugins(flags: RuntimeFlags.Info): PluginInstance[] {
  return [
    // Temporary rollout: pre-release builds use WebSockets by default; releases require explicit opt-in.
    (input) =>
      CodexAuthPlugin(input, {
        experimentalWebSockets: experimentalWebSocketsEnabled({ enabled: flags.experimentalWebSockets }),
      }),
    CopilotAuthPlugin,
    gitlabAuthPlugin,
    PoeAuthPlugin,
    CloudflareWorkersAuthPlugin,
    CloudflareAIGatewayAuthPlugin,
    AzureAuthPlugin,
    DigitalOceanAuthPlugin,
    SnowflakeCortexAuthPlugin,
    XaiAuthPlugin,
    PiiGatePlugin,
    OpencodeAuthPlugin,
  ]
}

function isServerPlugin(value: unknown): value is PluginInstance {
  return typeof value === "function"
}

function getServerPlugin(value: unknown) {
  if (isServerPlugin(value)) return value
  if (!value || typeof value !== "object" || !("server" in value)) return
  if (!isServerPlugin(value.server)) return
  return value.server
}

function getLegacyPlugins(mod: Record<string, unknown>) {
  const plugin = getServerPlugin(mod.default)
  return plugin ? [plugin] : []
}

async function applyPlugin(load: PluginLoader.Loaded, input: PluginInput, hooks: Hooks[], disabled: Set<string>) {
  const pluginResult = readV1Plugin(load.mod, load.spec, "server", "detect")
  if (pluginResult.ok) {
    const plugin = pluginResult.value
    const id = await resolvePluginId(load.source, load.spec, load.target, readPluginId(plugin.id, load.spec), load.pkg)
    if (disabled.has(id)) return false
    hooks.push(await (plugin as PluginModule).server(input, load.options))
    return true
  }

  // If the plugin explicitly exports both server and tui, it's invalid - don't fall through to legacy
  const value = load.mod.default
  if (isRecord(value) && "server" in value && "tui" in value) {
    return false
  }

  for (const server of getLegacyPlugins(load.mod)) {
    hooks.push(await server(input, load.options))
  }
  return true
}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const events = yield* EventV2Bridge.Service
    const config = yield* Config.Service
    const flags = yield* RuntimeFlags.Service

    const state = yield* InstanceState.make<State>(
      Effect.fn("Plugin.state")(function* (ctx) {
        const hooks: Hooks[] = []
        const bridge = yield* EffectBridge.make()

        function publishPluginError(message: string) {
          bridge.fork(events.publish(Session.Event.Error, { error: EventError.unknown(message) }))
        }

        const { Server } = yield* Effect.promise(() => import("../server/server"))

        // Build the plugin client's in-process HTTP handler from the listener's
        // own memoMap so it reuses the listener's already-initialized
        // InstanceStore. Routing the client through a fresh memoMap (or
        // Server.Default().app) constructs a second InstanceStore and reloads
        // every plugin a second time.
        const listenerCtx = yield* Effect.context()
        const { HttpApiApp } = yield* Effect.promise(() => import("../server/routes/instance/httpapi/server"))
        const { disposeMiddleware } = yield* Effect.promise(() => import("../server/routes/instance/httpapi/lifecycle"))
        const listenerMemoMap = Context.get(listenerCtx as Context.Context<Layer.CurrentMemoMap>, Layer.CurrentMemoMap)
        const instanceHandler = HttpRouter.toWebHandler(HttpApiApp.routes, {
          disableLogger: true,
          memoMap: listenerMemoMap,
          middleware: disposeMiddleware,
        }).handler
        const client = createOpencodeClient({
          baseUrl: Server.url?.toString() ?? "http://localhost:4096",
          directory: ctx.directory,
          headers: ServerAuth.headers(),
          fetch: (req) => instanceHandler(req, listenerCtx as Context.Context<any>),
        })
        const cfg = yield* config.get()
        const input: PluginInput = {
          client,
          project: ctx.project,
          worktree: ctx.worktree,
          directory: ctx.directory,
          experimental_workspace: {
            register(type: string, adapter: PluginWorkspaceAdapter) {
              registerAdapter(ctx.project.id, type, adapter as WorkspaceAdapter)
            },
          },
          get serverUrl(): URL {
            return Server.url ?? new URL("http://localhost:4096")
          },
          $: (typeof Bun === "undefined" ? undefined : Bun.$) as unknown as PluginInput["$"],
        }

        for (const plugin of flags.disableDefaultPlugins ? [] : internalPlugins(flags)) {
          const init = yield* Effect.tryPromise({
            try: () => plugin(input),
            catch: errorMessage,
          }).pipe(
            Effect.tapError((error) => Effect.logError("failed to load internal plugin", { name: plugin.name, error })),
            Effect.option,
          )
          if (init._tag === "Some") hooks.push(init.value)
        }

        // Notify internal plugins of current config eagerly
        for (const hook of hooks) {
          yield* Effect.tryPromise({
            try: () => Promise.resolve(hook.config?.(cfg as Record<string, unknown>)),
            catch: errorMessage,
          }).pipe(
            Effect.tapError((error) => Effect.logError("plugin config hook failed", { error })),
            Effect.ignore,
          )
        }

        const internal = [...hooks]
        const fileHooks: Hooks[] = []

        const origins = flags.pure
          ? []
          : (cfg.plugin_origins ?? []).filter((p) => !flags.disableDefaultPlugins || p.scope !== "global")
        if (flags.pure && cfg.plugin_origins?.length) {
        }

        const allowlist = cfg.pluginAllowlist
        const enabled = yield* Effect.promise(() => PluginEnabled.read())
        const disabled = new Set(
          Object.entries(enabled)
            .filter(([, value]) => !value)
            .map(([id]) => id),
        )

        const loadBatch = (batch: typeof origins) =>
          Effect.gen(function* () {
            const fresh: Hooks[] = []
            if (batch.length === 0) return fresh
            yield* config.waitForDependencies()

            const loaded = yield* Effect.promise(() =>
              PluginLoader.loadExternal({
                items: batch,
                kind: "server",
                allowlist,
                report: {
                  start(_candidate) {},
                  missing(_candidate, _retry, _message) {},
                  error(_candidate, _retry, stage, error, _resolved) {
                    const spec = _candidate.plan.spec
                    const cause = error instanceof Error ? (error.cause ?? error) : error
                    const message = stage === "load" ? errorMessage(error) : errorMessage(cause)

                    if (stage === "install") {
                      const parsed = parsePluginSpecifier(spec)
                      publishPluginError(`Failed to install plugin ${parsed.pkg}@${parsed.version}: ${message}`)
                      return
                    }

                    if (stage === "compatibility") {
                      publishPluginError(`Plugin ${spec} skipped: ${message}`)
                      return
                    }

                    if (stage === "entry") {
                      publishPluginError(`Failed to load plugin ${spec}: ${message}`)
                      return
                    }

                    publishPluginError(`Failed to load plugin ${spec}: ${message}`)
                  },
                },
              }),
            )
            for (const load of loaded) {
              if (!load) continue
              const before = hooks.length
              let applied = false

              // Keep plugin execution sequential so hook registration and execution
              // order remains deterministic across plugin runs.
              yield* Effect.tryPromise({
                try: async () => {
                  applied = await applyPlugin(load, input, hooks, disabled)
                },
                catch: (err) => {
                  const message = errorMessage(err)
                  return message
                },
              }).pipe(
                Effect.tapError((error) => Effect.logError("failed to load plugin", { path: load.spec, error })),
                Effect.catch((error) => {
                  publishPluginError(`Failed to load plugin ${load.spec}: ${error}`)
                  return Effect.void
                }),
              )

              if (!applied) continue

              if (load.pkg) {
                yield* Effect.tryPromise({
                  try: async () => {
                    const entry = await resolveToolsEntrypoint(load.spec, load.pkg!)
                    if (!entry) return
                    const toolsMod = await import(entry)
                    const toolDefs: Record<string, ToolDefinition> = {}
                    for (const [id, def] of Object.entries(toolsMod)) {
                      if (def && typeof def === "object" && "args" in def && "description" in def && "execute" in def) {
                        const toolId =
                          id === "default"
                            ? (new URL(entry).pathname
                                .split("/")
                                .pop()
                                ?.replace(/\.[^/.]+$/, "") ?? "unknown")
                            : id
                        toolDefs[toolId] = def as unknown as ToolDefinition
                      }
                    }
                    if (Object.keys(toolDefs).length > 0) {
                      hooks.push({ tool: toolDefs } as Hooks)
                    }
                  },
                  catch: errorMessage,
                }).pipe(
                  Effect.tapError((error) =>
                    Effect.logError("failed to load plugin tools", { spec: load.spec, error }),
                  ),
                  Effect.ignore,
                )
              }

              fresh.push(...hooks.slice(before))
            }

            for (const hook of fresh) {
              yield* Effect.tryPromise({
                try: () => Promise.resolve(hook.config?.(cfg as Record<string, unknown>)),
                catch: errorMessage,
              }).pipe(
                Effect.tapError((error) => Effect.logError("plugin config hook failed", { error })),
                Effect.ignore,
              )
            }
            return fresh
          })

        // File plugins resolve from local disk (no npm), so this phase settles
        // in milliseconds and is awaited on the critical path via listFast().
        // Npm resolve/verify + dynamic import stays in the background merge.
        // Hook order becomes internal, file (config order), npm (config order).
        const externalFiles = yield* Effect.cached(
          Effect.fn("Plugin.loadExternalFiles")(function* () {
            fileHooks.push(...(yield* loadBatch(origins.filter((p) => pluginSource(ConfigPlugin.pluginSpecifier(p.spec)) === "file"))))
          })().pipe(
            Effect.catchCause((cause) => Effect.logError("background external file plugin load failed", { cause })),
          ),
        )
        const deferredExternal = yield* Effect.cached(
          Effect.fn("Plugin.loadExternal")(function* () {
            yield* externalFiles
            yield* loadBatch(origins.filter((p) => pluginSource(ConfigPlugin.pluginSpecifier(p.spec)) !== "file"))

            // Notify all plugins (internal + newly loaded external) of current config
            for (const hook of hooks) {
              yield* Effect.tryPromise({
                try: () => Promise.resolve(hook.config?.(cfg as Record<string, unknown>)),
                catch: errorMessage,
              }).pipe(
                Effect.tapError((error) => Effect.logError("plugin config hook failed", { error })),
                Effect.ignore,
              )
            }

            // Build hook dispatch map for O(1) trigger lookup
            hookMap.clear()
            for (const hook of hooks) {
              for (const key in hook) {
                const fn = (hook as Record<string, unknown>)[key]
                if (typeof fn !== "function") continue
                let list = hookMap.get(key)
                if (!list) {
                  list = []
                  hookMap.set(key, list)
                }
                list.push(fn)
              }
            }

            // After the config hooks above, so listeners can refresh the roster boot already fetched.
            yield* Effect.forEach(
              origins,
              (origin) =>
                events.publish(PluginEvent.Added, { id: PluginID.make(ConfigPlugin.pluginSpecifier(origin.spec)) }),
              { discard: true },
            )
          })().pipe(
            Effect.catchCause((cause) => Effect.logError("background external plugin load failed", { cause })),
          ),
        )

        // Start-early: kick off the full external load without blocking. list(),
        // trigger(), MCP init and Provider's background merge join this same
        // cached computation (await-late); listFast() joins only the file
        // phase. Failures surface via publishPluginError/logError inside the
        // cached effects, so the forked fiber can neither fail boot nor leak
        // an unhandled rejection.
        yield* deferredExternal.pipe(Effect.forkScoped)

        const hookMap = new Map<string, Function[]>()
        const unsubscribe = yield* events.listen((event) => {
          if (event.location?.directory !== ctx.directory) return Effect.void
          return Effect.sync(() => {
            for (const hook of hooks) {
              void hook["event"]?.({ event: { id: event.id, type: event.type, properties: event.data } as Event })
            }
          })
        })
        yield* Effect.addFinalizer(() => unsubscribe)

        yield* Effect.addFinalizer(() =>
          Effect.forEach(
            hooks,
            (hook) =>
              Effect.tryPromise({
                try: () => Promise.resolve(hook.dispose?.()),
                catch: errorMessage,
              }).pipe(
                Effect.tapError((error) => Effect.logError("plugin dispose hook failed", { error })),
                Effect.ignore,
              ),
            { discard: true },
          ),
        )

        return { hooks, hookMap, deferredExternal, externalFiles, internal, fileHooks }
      }),
    )

    const trigger = Effect.fn("Plugin.trigger")(function* <
      Name extends TriggerName,
      Output = Parameters<Required<Hooks>[Name]>[1],
    >(name: Name, input: unknown, output: Output) {
      if (!name) return output
      // Don't trigger lazy init — same rationale as list(): plugin bootstrap
      // involves dynamic server imports and may be called from within other
      // InstanceState inits. No-op until the service is fully booted.
      const ready = yield* InstanceState.has(state)
      if (!ready) return output
      const s = yield* InstanceState.get(state)
      yield* s.deferredExternal
      const fns = s.hookMap.get(name)
      if (fns) {
        for (const fn of fns) {
          yield* Effect.promise(async () => fn(input, output))
        }
      }
      return output
    })

    const list = Effect.fn("Plugin.list")(function* () {
      // Trigger lazy init on first call — Plugin bootstrap is expensive
      // (dynamic server imports, internal plugin loading) but callers like
      // ProviderAuth need the full plugin list to build auth hooks. The
      // InstanceState factory runs exactly once per directory (ScopedCache),
      // so subsequent calls are cheap. The deadlock scenario mentioned in
      // earlier comments (Provider -> plugin.list during Plugin init) is not
      // possible because Plugin's init does not call list().
      const s = yield* InstanceState.get(state)
      yield* s.deferredExternal
      return s.hooks
    })

    const listFast = Effect.fn("Plugin.listFast")(function* () {
      const s = yield* InstanceState.get(state)
      yield* s.externalFiles
      return [...s.internal, ...s.fileHooks]
    })

    const init = Effect.fn("Plugin.init")(function* () {
      // Fast ensure only: internal plugins load synchronously in the state
      // factory and external loading was kicked off there. Never await
      // deferredExternal here — that npm resolve/verify + dynamic import cost
      // stays off the boot critical path. Consumers needing the full list
      // await it via list()/trigger().
      yield* InstanceState.get(state).pipe(Effect.asVoid)
    })

    return Service.of({ trigger, list, listFast, init })
  }),
)

export const defaultLayer = layer.pipe(
  Layer.provide(EventV2Bridge.defaultLayer),
  Layer.provide(Config.defaultLayer),
  Layer.provide(RuntimeFlags.defaultLayer),
)

export const node = LayerNode.make(layer, [EventV2Bridge.node, Config.node, RuntimeFlags.node])

export * as Plugin from "."
