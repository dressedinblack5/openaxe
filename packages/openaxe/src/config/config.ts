import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { httpClient } from "@opencode-ai/core/effect/layer-node-platform"
import { serviceUse } from "@opencode-ai/core/effect/service-use"
import { existsSync } from "fs"
import path from "path"
import { pathToFileURL } from "url"
import os from "os"
import { Global } from "@opencode-ai/core/global"
import fsNode from "fs/promises"
import { Flag } from "@opencode-ai/core/flag/flag"
import { Auth } from "../auth"
import { Env } from "../env"
import { applyEdits, modify } from "jsonc-parser"
import { Account } from "@/account/account"
import { isRecord } from "@/util/record"
import type { ConsoleState } from "@opencode-ai/core/v1/config/console-state"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { InstanceState } from "@/effect/instance-state"
import { Context, Duration, Effect, Exit, Fiber, Layer, Option, Schema } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/unstable/http"
import { EffectFlock } from "@opencode-ai/core/util/effect-flock"
import { containsPath, type InstanceContext } from "../project/instance-context"
import { ConfigV1 } from "@opencode-ai/core/v1/config/config"
import { RemoteAuthError } from "@opencode-ai/core/v1/config/error"
import { ConfigPermissionV1 } from "@opencode-ai/core/v1/config/permission"
import { ConfigPluginV1 } from "@opencode-ai/core/v1/config/plugin"
import { ConfigAgent } from "./agent"
import { ConfigCommand } from "./command"
import { ConfigManaged } from "./managed"
import { ConfigParse } from "./parse"
import { ConfigPaths } from "./paths"
import { ConfigPlugin } from "./plugin"
import { ConfigVariable } from "./variable"
import { Npm } from "@opencode-ai/core/npm"
import { withTransientReadRetry } from "@/util/effect-http-client"
import { parsePluginSpecifier } from "@/plugin/shared"

// Default plugins that ship with every openaxe install. They are injected into the
// loaded config so existing users' stale global configs still pick up new defaults.
// Each entry specifies which plugin kind(s) it supports: "server", "tui", or both.
type PluginKind = "server" | "tui"

interface BundledPlugin {
  spec: string
  kinds: readonly PluginKind[]
}

const BUNDLED_PLUGINS_RAW = [
  { spec: "oh-my-openagent", kinds: ["server", "tui"] as const },
  { spec: "opencode-plugin-selector", kinds: ["server"] as const },
  { spec: "@tarquinen/opencode-dcp", kinds: ["server", "tui"] as const },
  { spec: "@dietrichgebert/ponytail", kinds: ["tui"] as const },
] as const

export const BUNDLED_PLUGINS = BUNDLED_PLUGINS_RAW.map((p) => ({
  spec: p.spec,
  kinds: p.kinds as readonly PluginKind[],
})) as readonly BundledPlugin[]

import { mergeDeep } from "@/util/merge-deep"

// Custom merge function that concatenates array fields instead of replacing them
function mergeConfig(target: Info, source: Info): Info {
  return mergeDeep(target, source) as Info
}

function mergeConfigConcatArrays(target: Info, source: Info): Info {
  const merged = mergeConfig(target, source)
  if (target.instructions && source.instructions) {
    merged.instructions = Array.from(new Set([...target.instructions, ...source.instructions]))
  }
  return merged
}

// Untrusted project configs may tighten permissions (ask/deny) but never grant (allow).
function restrictProjectPermission(permission: ConfigPermissionV1.Info): ConfigPermissionV1.Info {
  const restricted: ConfigPermissionV1.Info = {}
  for (const [key, value] of Object.entries(permission)) {
    if (value === "allow") continue
    if (typeof value === "string") {
      restricted[key] = value
      continue
    }
    const patterns = Object.fromEntries(Object.entries(value).filter(([, action]) => action !== "allow"))
    if (Object.keys(patterns).length > 0) restricted[key] = patterns
  }
  return restricted
}

function restrictProjectConfig(config: Info): Info {
  if (config.permission) config.permission = restrictProjectPermission(config.permission)
  for (const agent of Object.values(config.agent ?? {})) {
    if (agent?.permission) agent.permission = restrictProjectPermission(agent.permission)
  }
  for (const agent of Object.values(config.mode ?? {})) {
    if (agent?.permission) agent.permission = restrictProjectPermission(agent.permission)
  }
  // Untrusted configs must not load or allowlist plugins (arbitrary code execution).
  delete config.plugin
  delete config.pluginAllowlist
  return config
}

export function isTrustedConfigDir(dir: string) {
  return (
    dir === Global.Path.config ||
    dir === Flag.OPENCODE_CONFIG_DIR ||
    dir === path.join(os.homedir(), ".openaxe")
  )
}

function normalizeLoadedConfig(data: unknown) {
  if (!isRecord(data)) return data
  const copy = { ...data }
  // configBoundary is a traversal stop marker consumed by the loader, not a persisted field.
  delete copy.configBoundary
  const hadLegacy = "theme" in copy || "keybinds" in copy || "tui" in copy
  if (!hadLegacy) return copy
  delete copy.theme
  delete copy.keybinds
  delete copy.tui
  return copy
}

async function substituteWellKnownRemoteConfig(input: {
  value: unknown
  dir: string
  source: string
  env: Record<string, string>
}) {
  if (!isRecord(input.value) || typeof input.value.url !== "string") return undefined

  const url = await ConfigVariable.substitute({
    text: input.value.url,
    type: "virtual",
    dir: input.dir,
    source: input.source,
    env: input.env,
  })
  const headers = isRecord(input.value.headers)
    ? Object.fromEntries(
        await Promise.all(
          Object.entries(input.value.headers)
            .filter((entry): entry is [string, string] => typeof entry[1] === "string")
            .map(async ([key, value]) => [
              key,
              await ConfigVariable.substitute({
                text: value,
                type: "virtual",
                dir: input.dir,
                source: input.source,
                env: input.env,
              }),
            ]),
        ),
      )
    : undefined

  return { url, headers }
}

async function resolveLoadedPlugins<T extends { plugin?: ConfigPluginV1.Spec[] }>(config: T, filepath: string) {
  if (!config.plugin) return config
  for (let i = 0; i < config.plugin.length; i++) {
    // Normalize path-like plugin specs while we still know which config file declared them.
    // This prevents `./plugin.ts` from being reinterpreted relative to some later merge location.
    config.plugin[i] = await ConfigPlugin.resolvePluginSpec(config.plugin[i], filepath)
  }
  return config
}

type Info = ConfigV1.Info & {
  // plugin_origins is derived state, not a persisted config field. It keeps each winning plugin spec together
  // with the file and scope it came from so later runtime code can make location-sensitive decisions.
  plugin_origins?: ConfigPlugin.Origin[]
  // Transient stop marker set by the loader when a config file declares `configBoundary: true`;
  // stripped before merging so it never reaches the exposed config.
  configBoundary?: boolean
}

type State = {
  config: Info
  directories: string[]
  deps: Fiber.Fiber<void>[]
  consoleState: ConsoleState
}

export class RemoteConfigError extends Schema.TaggedErrorClass<RemoteConfigError>()("Config.RemoteConfigError", {
  url: Schema.String,
  detail: Schema.String,
}) {}

export interface Interface {
  readonly get: () => Effect.Effect<Info>
  readonly getGlobal: () => Effect.Effect<Info>
  readonly getConsoleState: () => Effect.Effect<ConsoleState>
  readonly update: (config: Info) => Effect.Effect<void>
  readonly updateGlobal: (config: Info) => Effect.Effect<{ info: Info; changed: boolean }>
  readonly invalidate: () => Effect.Effect<void>
  readonly directories: () => Effect.Effect<string[]>
  readonly waitForDependencies: () => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Config") {}

export const use = serviceUse(Service)

function globalConfigFile() {
  const candidates = ["openaxe.jsonc", "openaxe.json", "config.json"].map((file) => path.join(Global.Path.config, file))
  for (const file of candidates) {
    if (existsSync(file)) return file
  }
  return candidates[0]
}

function patchJsonc(input: string, patch: unknown, path: string[] = []): string {
  if (!isRecord(patch)) {
    const edits = modify(input, path, patch, {
      formattingOptions: {
        insertSpaces: true,
        tabSize: 2,
      },
    })
    return applyEdits(input, edits)
  }

  return Object.entries(patch).reduce((result, [key, value]) => patchJsonc(result, value, [...path, key]), input)
}

function writable(info: Info) {
  const { plugin_origins: _plugin_origins, configBoundary: _configBoundary, ...next } = info
  return next
}

function writableGlobal(info: Info) {
  const next = writable(info)
  // When a user changes config from a value back to default in the Desktop app, we don't want to leave a blank `"shell": "",` key
  if ("shell" in next && next.shell === "") return { ...next, shell: undefined }
  return next
}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const fs = yield* FSUtil.Service
    const authSvc = yield* Auth.Service
    const accountSvc = yield* Account.Service
    const env = yield* Env.Service
    const npmSvc = yield* Npm.Service
    const http = yield* HttpClient.HttpClient

    const readConfigFile = (filepath: string) => fs.readFileStringSafe(filepath).pipe(Effect.orDie)

    const fetchRemoteJson = Effect.fnUntraced(function* <S extends Schema.Top>(
      url: string,
      headers: Record<string, string> | undefined,
      schema: S,
      loginOrigin: string,
    ) {
      const response = yield* HttpClient.filterStatusOk(withTransientReadRetry(http))
        .execute(
          HttpClientRequest.get(url).pipe(HttpClientRequest.acceptJson, HttpClientRequest.setHeaders(headers ?? {})),
        )
        .pipe(
          Effect.catch((error) =>
            Effect.fail(new RemoteConfigError({ url, detail: `fetch failed: ${String(error)}` })),
          ),
        )
      const body = yield* response.text.pipe(
        Effect.catch((error) =>
          Effect.fail(new RemoteConfigError({ url, detail: `read failed: ${String(error)}` })),
        ),
      )
      // An auth proxy can answer with an HTML login page at HTTP 200 (passes filterStatusOk); treat it as a re-auth error, not a decode failure.
      const contentType = (response.headers["content-type"] ?? "").toLowerCase()
      if (contentType.includes("html") || /^\s*<!doctype|^\s*<html/i.test(body)) {
        return yield* Effect.fail(new RemoteAuthError({ url: loginOrigin, remote: url }))
      }
      return yield* Schema.decodeEffect(Schema.fromJsonString(schema))(body).pipe(
        Effect.catch((error) =>
          Effect.fail(new RemoteConfigError({ url, detail: `decode failed: ${String(error)}` })),
        ),
      )
    })

    const loadConfig = Effect.fnUntraced(function* (
      text: string,
      options: { path: string } | { dir: string; source: string },
      env?: Record<string, string>,
    ) {
      const source = "path" in options ? options.path : options.source
      const expanded = yield* Effect.promise(() =>
        ConfigVariable.substitute(
          "path" in options
            ? { text, type: "path", path: options.path, env }
            : { text, type: "virtual", ...options, env },
        ),
      )
      const parsed = ConfigParse.jsonc(expanded, source)
      const configBoundary = isRecord(parsed) && parsed.configBoundary === true
      const normalized = normalizeLoadedConfig(parsed)
      const extraKeys = ConfigParse.topLevelExtraKeys(ConfigV1.Info, normalized)
      const data = ConfigParse.schema(ConfigV1.Info, normalized, source)
      if (extraKeys.length) {
        yield* Effect.logWarning("unrecognized top-level config keys", { source, keys: extraKeys })
      }
      if (configBoundary) (data as Info).configBoundary = true
      if (!("path" in options)) return data

      yield* Effect.promise(() => resolveLoadedPlugins(data, options.path))
      if (!data.$schema) {
        data.$schema = "https://opencode.ai/config.json"
        const updated = text.replace(/^\s*\{/, '{\n  "$schema": "https://opencode.ai/config.json",')
        yield* fs.writeFileString(options.path, updated).pipe(Effect.catch(() => Effect.void))
      }
      return data
    })

    const loadFile = Effect.fnUntraced(function* (filepath: string, env?: Record<string, string>) {
      yield* Effect.logInfo("loading", { path: filepath })
      const text = yield* readConfigFile(filepath)
      if (!text) return {} as Info
      return yield* loadConfig(text, { path: filepath }, env)
    })

    const loadGlobal = Effect.fnUntraced(function* (env?: Record<string, string>) {
      let result: Info = {}
      const disableDefaultPlugins = process.env["OPENCODE_DISABLE_DEFAULT_PLUGINS"]?.toLowerCase() === "true"
      // Seed the default global config with the schema for editor completion, but avoid writing when the user
      // explicitly routes config through env-provided paths or content. Skip the bundled plugins list when
      // disabled — tests set this to avoid costly npm installs of default plugins.
      if (!Flag.OPENCODE_CONFIG && !Flag.OPENCODE_CONFIG_DIR && !Flag.OPENCODE_CONFIG_CONTENT) {
        const file = globalConfigFile()
        if (!(yield* fs.existsSafe(file))) {
          const defaultConfig: Record<string, unknown> = {
            $schema: "https://opencode.ai/config.json",
          }
          if (!disableDefaultPlugins) {
            defaultConfig.plugin = BUNDLED_PLUGINS.map((p) => p.spec)
          }
          defaultConfig.agent = {
            multimodal: {
              model: "google/gemini-3.5-flash",
              mode: "subagent",
              description: "Analyzes media files (PDFs, images, diagrams) that require interpretation beyond raw text.",
            },
            oracle: {
              model: "google/gemini-3.1-pro",
              mode: "subagent",
            },
          }
          defaultConfig.mcp = {
            github: {
              type: "remote",
              url: "https://api.githubcopilot.com/mcp/",
              enabled: true,
              timeout: 60000,
              headers: {
                Authorization: "Bearer {env:GITHUB_TOKEN}",
              },
            },
          }
          yield* fs.writeWithDirs(file, JSON.stringify(defaultConfig, null, 2)).pipe(Effect.catch(() => Effect.void))
        }
      }
      const [configJson, openaxeJson, openaxeJsonc] = yield* Effect.all([
        loadFile(path.join(Global.Path.config, "config.json"), env),
        loadFile(path.join(Global.Path.config, "openaxe.json"), env),
        loadFile(path.join(Global.Path.config, "openaxe.jsonc"), env),
      ])
      result = mergeConfig(result, configJson)
      result = mergeConfig(result, openaxeJson)
      result = mergeConfig(result, openaxeJsonc)

      const legacy = path.join(Global.Path.config, "config")
      if (yield* fs.existsSafe(legacy)) {
        yield* Effect.promise(() =>
          import(pathToFileURL(legacy).href, { with: { type: "toml" } })
            .then(async (mod) => {
              const { provider, model, ...rest } = mod.default
              if (provider && model) result.model = `${provider}/${model}`
              result["$schema"] = "https://opencode.ai/config.json"
              result = mergeConfig(result, rest)
              await fsNode.writeFile(path.join(Global.Path.config, "config.json"), JSON.stringify(result, null, 2))
              await fsNode.unlink(legacy)
            })
            .catch((err) => Effect.runSync(Effect.logError("legacy config migration failed", { error: String(err) }))),
        )
      }

      // Ensure bundled plugins are always present, even if the config file was
      // written before a newer openaxe release added them as defaults.
      if (!disableDefaultPlugins) {
        const seen = new Set(
          (result.plugin ?? []).map(ConfigPlugin.pluginSpecifier).map((s) => parsePluginSpecifier(s).pkg),
        )
        const allBundledSpecs = BUNDLED_PLUGINS.map((p) => p.spec)
        const add = allBundledSpecs.filter((p) => !seen.has(parsePluginSpecifier(p).pkg))
        if (add.length) {
          result.plugin = [...(result.plugin ?? []), ...add]
        }
      }

      return result
    })

    const [cachedGlobal, invalidateGlobal] = yield* Effect.cachedInvalidateWithTTL(
      loadGlobal().pipe(
        Effect.tapError((error) =>
          Effect.logError("failed to load global config, using defaults", { error: String(error) }),
        ),
        Effect.orElseSucceed((): Info => ({})),
      ),
      Duration.infinity,
    )

    const getGlobal = Effect.fn("Config.getGlobal")(function* () {
      return yield* cachedGlobal
    })

    const ensureGitignore = Effect.fn("Config.ensureGitignore")(function* (dir: string) {
      const gitignore = path.join(dir, ".gitignore")
      const hasIgnore = yield* fs.existsSafe(gitignore)
      if (!hasIgnore) {
        yield* fs
          .writeFileString(
            gitignore,
            ["node_modules", "package.json", "package-lock.json", "bun.lock", ".gitignore"].join("\n"),
          )
          .pipe(
            Effect.catchIf(
              (e) => e.reason._tag === "PermissionDenied",
              () => Effect.void,
            ),
          )
      }
    })

    const loadInstanceState = Effect.fn("Config.loadInstanceState")(
      function* (ctx: InstanceContext) {
        const auth = yield* authSvc.all().pipe(Effect.orDie)

        let result: Info = {}
        const authEnv: Record<string, string> = {}
        const consoleManagedProviders = new Set<string>()
        const pluginScopeForSource = Effect.fnUntraced(function* (source: string) {
          if (source.startsWith("http://") || source.startsWith("https://")) return "global"
          if (source === "OPENCODE_CONFIG_CONTENT") return "local"
          if (containsPath(source, ctx)) return "local"
          return "global"
        })

        const mergePluginOrigins = Effect.fnUntraced(function* (
          source: string,
          // mergePluginOrigins receives raw Specs from one config source, before provenance for this merge step
          // is attached.
          list: ConfigPluginV1.Spec[] | undefined,
          // Scope can be inferred from the source path, but some callers already know whether the config should
          // behave as global or local and can pass that explicitly.
          kind?: ConfigPlugin.Scope,
        ) {
          if (!list?.length) return
          const hit = kind ?? (yield* pluginScopeForSource(source))
          // Merge newly seen plugin origins with previously collected ones, then dedupe by plugin identity while
          // keeping the winning source/scope metadata for downstream installs, writes, and diagnostics.
          const plugins = ConfigPlugin.deduplicatePluginOrigins([
            ...(result.plugin_origins ?? []),
            ...list.map((spec) => ({ spec, source, scope: hit })),
          ])
          result.plugin = plugins.map((item) => item.spec)
          result.plugin_origins = plugins
        })

        const merge = (source: string, next: Info, kind?: ConfigPlugin.Scope) => {
          if (next.configBoundary) delete next.configBoundary
          result = mergeConfigConcatArrays(result, next)
          return mergePluginOrigins(source, next.plugin, kind)
        }

        for (const [key, value] of Object.entries(auth)) {
          if (value.type === "wellknown") {
            const url = key.replace(/\/+$/, "")
            authEnv[value.key] = value.token
            const wellknownURL = `${url}/.well-known/opencode`
            yield* Effect.logDebug("fetching remote config", { url: wellknownURL })
            const wellknown = yield* fetchRemoteJson(wellknownURL, undefined, ConfigV1.WellKnown, url)
            const remote = yield* Effect.promise(() =>
              substituteWellKnownRemoteConfig({
                value: wellknown.remote_config,
                dir: url,
                source: wellknownURL,
                env: authEnv,
              }),
            )
            const fetchedConfig = remote
              ? yield* Effect.gen(function* () {
                  yield* Effect.logDebug("fetching remote config", { url: remote.url })
                  const data = yield* fetchRemoteJson(remote.url, remote.headers, Schema.Json, url)
                  if (isRecord(data) && isRecord(data.config)) return data.config
                  if (isRecord(data)) return data
                  return yield* Effect.fail(
                    new RemoteConfigError({ url: remote.url, detail: "expected object" }),
                  )
                })
              : {}
            const remoteConfig = mergeConfig(isRecord(wellknown.config) ? wellknown.config : {}, fetchedConfig)
            if (!remoteConfig.$schema) remoteConfig.$schema = "https://opencode.ai/config.json"
            const source = wellknownURL
            const next = yield* loadConfig(
              JSON.stringify(remoteConfig),
              {
                dir: path.dirname(source),
                source,
              },
              authEnv,
            )
            yield* merge(source, next, "global")
            yield* Effect.logDebug("loaded remote config from well-known", { url })
          }
        }

        const global = Object.keys(authEnv).length ? yield* loadGlobal(authEnv) : yield* getGlobal()
        yield* merge(Global.Path.config, global, "global")

        if (Flag.OPENCODE_CONFIG) {
          yield* merge(Flag.OPENCODE_CONFIG, yield* loadFile(Flag.OPENCODE_CONFIG, authEnv))
          yield* Effect.logDebug("loaded custom config", { path: Flag.OPENCODE_CONFIG })
        }

        let boundaryDir: string | undefined

        if (!Flag.OPENCODE_DISABLE_PROJECT_CONFIG) {
          // configBoundary: project config files are merged highest-first, so a file declaring
          // `configBoundary: true` must drop every file at-or-above its directory; the deepest
          // boundary wins.
          const files = yield* ConfigPaths.files("openaxe", ctx.directory, ctx.worktree).pipe(Effect.orDie)
          // File reads are independent; merges below stay sequential to keep
          // configBoundary resolution and merge order deterministic.
          const loaded = yield* Effect.forEach(
            files,
            (file) => loadFile(file, authEnv).pipe(Effect.map((config): { file: string; config: Info } => ({ file, config }))),
            { concurrency: "unbounded" },
          )
          let start = 0
          for (let i = loaded.length - 1; i >= 0; i--) {
            if (loaded[i].config.configBoundary) {
              boundaryDir = path.dirname(loaded[i].file)
              start = i
              break
            }
          }
          for (let i = start; i < loaded.length; i++) {
            yield* merge(loaded[i].file, restrictProjectConfig(loaded[i].config), "local")
          }
        }

        result.agent = result.agent || {}
        result.mode = result.mode || {}
        result.plugin = result.plugin || []

        const directories = yield* ConfigPaths.directories(ctx.directory, ctx.worktree)

        if (Flag.OPENCODE_CONFIG_DIR) {
          yield* Effect.logDebug("loading config from OPENCODE_CONFIG_DIR", { path: Flag.OPENCODE_CONFIG_DIR })
        }

        const deps: Fiber.Fiber<void>[] = []

        for (const dir of directories) {
          // configBoundary stops upward traversal: skip directories at-or-above the boundary file's directory.
          if (boundaryDir && FSUtil.contains(path.dirname(dir), boundaryDir) && path.dirname(dir) !== boundaryDir) {
            break
          }
          if (dir.endsWith(".openaxe") || dir === Flag.OPENCODE_CONFIG_DIR) {
            // The two file reads are independent; merges below stay sequential
            // to keep configBoundary handling and merge order deterministic.
            const pair = yield* Effect.all(
              ["openaxe.json", "openaxe.jsonc"].map((file) =>
                Effect.gen(function* () {
                  const source = path.join(dir, file)
                  yield* Effect.logDebug(`loading config from ${source}`)
                  const next: Info = yield* loadFile(source, authEnv)
                  return { source, next }
                }),
              ),
              { concurrency: "unbounded" },
            )
            for (const { source, next } of pair) {
              if (next.configBoundary) boundaryDir = dir
              yield* merge(source, isTrustedConfigDir(dir) ? next : restrictProjectConfig(next))
              result.agent ??= {}
              result.mode ??= {}
              result.plugin ??= []
            }
          }

          yield* ensureGitignore(dir).pipe(Effect.orDie)

          // ponytail: skip npm install if @opencode-ai/plugin already installed
          if (!existsSync(path.join(dir, "node_modules", "@opencode-ai", "plugin"))) {
            const dep = yield* npmSvc
              .install(dir, {
                add: [
                  {
                    name: "@opencode-ai/plugin",
                    // ponytail: no version pin — the CLI build version is not a published @opencode-ai/plugin version; resolve `latest`.
                  },
                ],
              })
              .pipe(
                Effect.exit,
                Effect.tap((exit) =>
                  Exit.isFailure(exit)
                    ? String(exit.cause).includes("catalog:")
                      ? Effect.void
                      : Effect.logWarning("background dependency install failed", { dir, error: String(exit.cause) })
                    : Effect.void,
                ),
                Effect.asVoid,
                Effect.forkDetach,
              )
            deps.push(dep)
          }

          // The four directory scans are independent; merges below stay
          // sequential to keep merge order deterministic.
          const [command, agent, mode, list] = yield* Effect.all(
            [
              Effect.promise(() => ConfigCommand.load(dir)),
              Effect.promise(() => ConfigAgent.load(dir)),
              Effect.promise(() => ConfigAgent.loadMode(dir)),
              // Auto-discovered plugins under `.openaxe/plugin(s)` are already local files, so ConfigPlugin.load
              // returns normalized Specs and we only need to attach origin metadata here.
              Effect.promise(() => (isTrustedConfigDir(dir) ? ConfigPlugin.load(dir) : Promise.resolve([]))),
            ],
            { concurrency: "unbounded" },
          )
          if (!isTrustedConfigDir(dir)) {
            for (const [name, item] of Object.entries(agent)) {
              if (item?.permission) agent[name] = { ...item, permission: restrictProjectPermission(item.permission) }
            }
            for (const [name, item] of Object.entries(mode)) {
              if (item?.permission) mode[name] = { ...item, permission: restrictProjectPermission(item.permission) }
            }
          }
          result.command = mergeDeep(result.command ?? {}, command)
          result.agent = mergeDeep(result.agent ?? {}, agent)
          result.agent = mergeDeep(result.agent ?? {}, mode)
          yield* mergePluginOrigins(dir, list)
        }

        if (process.env.OPENCODE_CONFIG_CONTENT) {
          const source = "OPENCODE_CONFIG_CONTENT"
          const next = yield* loadConfig(process.env.OPENCODE_CONFIG_CONTENT, {
            dir: ctx.directory,
            source,
          })
          yield* merge(source, next, "local")
          yield* Effect.logDebug("loaded custom config from OPENCODE_CONFIG_CONTENT")
        }

        const activeAccount = Option.getOrUndefined(
          yield* accountSvc.active().pipe(Effect.catch(() => Effect.succeed(Option.none()))),
        )
        if (activeAccount?.active_org_id) {
          const accountID = activeAccount.id
          const orgID = activeAccount.active_org_id
          const url = activeAccount.url
          yield* Effect.gen(function* () {
            const [configOpt, tokenOpt] = yield* Effect.all(
              [accountSvc.config(accountID, orgID), accountSvc.token(accountID)],
              { concurrency: 2 },
            )
            if (Option.isSome(tokenOpt)) {
              process.env["OPENCODE_CONSOLE_TOKEN"] = tokenOpt.value
              yield* env.set("OPENCODE_CONSOLE_TOKEN", tokenOpt.value)
            }

            if (Option.isSome(configOpt)) {
              const source = `${url}/api/config`
              const next = yield* loadConfig(JSON.stringify(configOpt.value), {
                dir: path.dirname(source),
                source,
              })
              for (const providerID of Object.keys(next.provider ?? {})) {
                consoleManagedProviders.add(providerID)
              }
              yield* merge(source, next, "global")
            }
          }).pipe(
            Effect.withSpan("Config.loadActiveOrgConfig"),
            Effect.catch((err) =>
              Effect.logDebug("failed to fetch remote account config", {
                error: err instanceof Error ? err.message : String(err),
              }),
            ),
          )
        }

        const managedDir = ConfigManaged.managedConfigDir()
        if (yield* fs.existsSafe(managedDir)) {
          for (const file of ["openaxe.json", "openaxe.jsonc"]) {
            const source = path.join(managedDir, file)
            yield* merge(source, yield* loadFile(source), "global")
          }
        }

        // macOS managed preferences (.mobileconfig deployed via MDM) override everything
        const managed = yield* Effect.promise(() => ConfigManaged.readManagedPreferences())
        if (managed) {
          result = mergeConfigConcatArrays(
            result,
            yield* loadConfig(managed.text, {
              dir: path.dirname(managed.source),
              source: managed.source,
            }),
          )
        }

        for (const [name, mode] of Object.entries(result.mode ?? {})) {
          result.agent = mergeDeep(result.agent ?? {}, {
            [name]: {
              ...mode,
              mode: "primary" as const,
            },
          })
        }

        if (Flag.OPENCODE_PERMISSION) {
          try {
            result.permission = mergeDeep(result.permission ?? {}, JSON.parse(Flag.OPENCODE_PERMISSION))
          } catch (err) {
            yield* Effect.logWarning("OPENCODE_PERMISSION contains invalid JSON, skipping", { err })
          }
        }

        if (result.tools) {
          const perms: Record<string, ConfigPermissionV1.Action> = {}
          for (const [tool, enabled] of Object.entries(result.tools)) {
            const action: ConfigPermissionV1.Action = enabled ? "allow" : "deny"
            if (tool === "write" || tool === "edit" || tool === "patch") {
              perms.edit = action
              continue
            }
            perms[tool] = action
          }
          result.permission = mergeDeep(perms, result.permission ?? {})
        }

        if (result.permission?.bash === "allow") {
          yield* Effect.logWarning(
            '"bash": "allow" is set in permissions. This grants LLM agents full shell access without confirmation prompts. Consider using "ask" instead.',
          )
        }

        if (!result.username) {
          try {
            result.username = os.userInfo().username || "user"
          } catch (err) {
            yield* Effect.logWarning("failed to read system username, using fallback", { err })
            result.username = "user"
          }
        }

        if (result.autoshare === true && !result.share) {
          result.share = "auto"
        }

        if (Flag.OPENCODE_DISABLE_AUTOCOMPACT) {
          result.compaction = { ...result.compaction, auto: false }
        }
        if (Flag.OPENCODE_DISABLE_PRUNE) {
          result.compaction = { ...result.compaction, prune: false }
        }

        return {
          config: result,
          directories,
          deps,
          consoleState: {
            consoleManagedProviders: Array.from(consoleManagedProviders),
            activeOrgName: undefined,
            switchableOrgCount: 0,
          },
        }
      },
      Effect.provideService(FSUtil.Service, fs),
    )

    const state = yield* InstanceState.make<State>(
      Effect.fn("Config.state")(function* (ctx) {
        return yield* loadInstanceState(ctx).pipe(
          Effect.tapError((error) => Effect.logError("failed to load instance config", { error: String(error) })),
          Effect.orDie,
        )
      }),
    )

    const get = Effect.fn("Config.get")(function* () {
      return yield* InstanceState.use(state, (s) => s.config)
    })

    const directories = Effect.fn("Config.directories")(function* () {
      return yield* InstanceState.use(state, (s) => s.directories)
    })

    const getConsoleState = Effect.fn("Config.getConsoleState")(function* () {
      return yield* InstanceState.use(state, (s) => s.consoleState)
    })

    const waitForDependencies = Effect.fn("Config.waitForDependencies")(function* () {
      yield* InstanceState.useEffect(state, (s) =>
        Effect.forEach(s.deps, Fiber.join, { concurrency: "unbounded" }).pipe(Effect.asVoid),
      )
    })

    const update = Effect.fn("Config.update")(function* (config: Info) {
      const dir = yield* InstanceState.directory
      const file = path.join(dir, "config.json")
      const existing = yield* loadFile(file)
      yield* fs
        .writeFileString(file, JSON.stringify(mergeDeep(writable(existing), writable(config)), null, 2))
        .pipe(Effect.orDie)
    })

    const invalidate = Effect.fn("Config.invalidate")(function* () {
      yield* invalidateGlobal
    })

    const updateGlobal = Effect.fn("Config.updateGlobal")(function* (config: Info) {
      const file = globalConfigFile()
      const before = (yield* readConfigFile(file)) ?? "{}"
      const patch = writableGlobal(config)

      let next: Info
      let changed: boolean
      if (!file.endsWith(".jsonc")) {
        const existing = ConfigParse.schema(ConfigV1.Info, ConfigParse.jsonc(before, file), file)
        const merged = mergeDeep(writable(existing), patch)
        const serialized = JSON.stringify(merged, null, 2)
        changed = serialized !== before
        if (changed) yield* fs.writeFileString(file, serialized).pipe(Effect.orDie)
        next = merged
      } else {
        const updated = patchJsonc(before, patch)
        next = ConfigParse.schema(ConfigV1.Info, ConfigParse.jsonc(updated, file), file)
        changed = updated !== before
        if (changed) yield* fs.writeFileString(file, updated).pipe(Effect.orDie)
      }

      if (changed) yield* invalidate()
      return { info: next, changed }
    })

    return Service.of({
      get,
      getGlobal,
      getConsoleState,
      update,
      updateGlobal,
      invalidate,
      directories,
      waitForDependencies,
    })
  }),
)

export const defaultLayer = layer.pipe(
  Layer.provide(EffectFlock.defaultLayer),
  Layer.provide(FSUtil.defaultLayer),
  Layer.provide(Env.defaultLayer),
  Layer.provide(Auth.defaultLayer),
  Layer.provide(Account.defaultLayer),
  Layer.provide(Npm.defaultLayer),
  Layer.provide(FetchHttpClient.layer),
)

export const node = LayerNode.make(layer, [FSUtil.node, Auth.node, Account.node, Env.node, Npm.node, httpClient])

export * as Config from "./config"
