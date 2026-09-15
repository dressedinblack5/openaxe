import {
  checkPluginCompatibility,
  createPluginEntry,
  isDeprecatedPlugin,
  pluginSource,
  resolvePluginTarget,
  type PluginAllowlist,
  type PluginKind,
  type PluginPackage,
  type PluginSource,
} from "./shared"
import { ConfigPlugin } from "@/config/plugin"
import { ConfigPluginV1 } from "@opencode-ai/core/v1/config/plugin"
import { InstallationVersion } from "@opencode-ai/core/installation/version"

// A normalized plugin declaration derived from config before any filesystem or npm work happens.
export type Plan = {
  spec: string
  options: ConfigPluginV1.Options | undefined
  deprecated: boolean
}

// A plugin that has been resolved to a concrete target and entrypoint on disk.
export type Resolved = Plan & {
  source: PluginSource
  target: string
  entry: string
  pkg?: PluginPackage
}

// A plugin target we could inspect, but which does not expose the requested kind of entrypoint.
export type Missing = Plan & {
  source: PluginSource
  target: string
  pkg?: PluginPackage
  message: string
}

// A resolved plugin whose module has been imported successfully.
export type Loaded = Resolved & {
  mod: Record<string, unknown>
}

type Candidate = { origin: ConfigPlugin.Origin; plan: Plan }
type Report = {
  // Called before each attempt so callers can log initial load attempts and retries uniformly.
  start?: (candidate: Candidate, retry: boolean) => void
  // Called when the package exists but does not provide the requested entrypoint.
  missing?: (candidate: Candidate, retry: boolean, message: string, resolved: Missing) => void
  // Called for operational failures such as install, compatibility, or dynamic import errors.
  error?: (
    candidate: Candidate,
    retry: boolean,
    stage: "install" | "entry" | "compatibility" | "load",
    error: unknown,
    resolved?: Resolved,
  ) => void
}

type AttemptResult<R> = {
  value?: R
  retry: boolean
}

function errorMessage(error: unknown) {
  if (!error || typeof error !== "object") return ""
  const message = "message" in error && typeof error.message === "string" ? error.message : ""
  return message
}

function isRetryableResolveError(stage: "install" | "entry" | "compatibility", error: unknown) {
  if (stage !== "install") return false
  return errorMessage(error).includes("missing package.json or index file")
}

// Normalize a config item into the loader's internal representation.
function plan(item: ConfigPluginV1.Spec): Plan {
  const spec = ConfigPlugin.pluginSpecifier(item)
  return { spec, options: ConfigPlugin.pluginOptions(item), deprecated: isDeprecatedPlugin(spec) }
}

// Resolve a configured plugin into a concrete entrypoint that can later be imported.
//
// The stages here intentionally separate install/target resolution, entrypoint detection,
// and compatibility checks so callers can report the exact reason a plugin was skipped.
export async function resolve(
  plan: Plan,
  kind: PluginKind,
  allowlist?: PluginAllowlist,
): Promise<
  | { ok: true; value: Resolved }
  | { ok: false; stage: "missing"; value: Missing }
  | { ok: false; stage: "install" | "entry" | "compatibility"; error: unknown }
> {
  // First make sure the plugin exists locally, installing npm plugins on demand.
  let target = ""
  try {
    target = await resolvePluginTarget(plan.spec, allowlist)
  } catch (error) {
    return { ok: false as const, stage: "install" as const, error }
  }
  if (!target) {
    return { ok: false as const, stage: "install" as const, error: new Error(`Plugin ${plan.spec} target is empty`) }
  }

  // Then inspect the target for the requested server/tui entrypoint.
  let base
  try {
    base = await createPluginEntry(plan.spec, target, kind)
  } catch (error) {
    return { ok: false as const, stage: "entry" as const, error }
  }
  if (!base.entry) {
    return {
      ok: false as const,
      stage: "missing" as const,
      value: {
        ...plan,
        source: base.source,
        target: base.target,
        pkg: base.pkg,
        message: `Plugin ${plan.spec} does not expose a ${kind} entrypoint`,
      },
    }
  }

  // npm plugins can declare which opencode versions they support; file plugins are treated
  // as local development code and skip this compatibility gate.
  if (base.source === "npm") {
    try {
      await checkPluginCompatibility(base.target, InstallationVersion, base.pkg)
    } catch (error) {
      return { ok: false as const, stage: "compatibility" as const, error }
    }
  }
  return {
    ok: true as const,
    value: { ...plan, source: base.source, target: base.target, entry: base.entry, pkg: base.pkg },
  }
}

// Import the resolved module only after all earlier validation has succeeded.
export async function load(row: Resolved): Promise<{ ok: true; value: Loaded } | { ok: false; error: unknown }> {
  if (!row.entry || typeof row.entry !== "string") {
    return { ok: false, error: new Error(`Plugin ${row.spec} has invalid entrypoint: ${String(row.entry)}`) }
  }
  let mod
  try {
    mod = await import(row.entry)
  } catch (error) {
    const msg = errorMessage(error)
    if (msg.includes("path must be a string") || msg.includes("file descriptor")) {
      return { ok: false, error: new Error(`Plugin ${row.spec} entrypoint is not a valid path: ${row.entry}`) }
    }
    return { ok: false, error }
  }
  if (!mod) return { ok: false, error: new Error(`Plugin ${row.spec} module is empty`) }
  if (!mod.default) return { ok: false, error: new Error(`Plugin ${row.spec} does not export a default plugin (expected default export with server() or tui())`) }
  return { ok: true, value: { ...row, mod } }
}

// Run one candidate through the full pipeline: resolve, optionally surface a missing entry,
// import the module, and finally let the caller transform the loaded plugin into any result type.
async function attempt<R>(
  candidate: Candidate,
  kind: PluginKind,
  retry: boolean,
  finish: ((load: Loaded, origin: ConfigPlugin.Origin, retry: boolean) => Promise<R | undefined>) | undefined,
  missing: ((value: Missing, origin: ConfigPlugin.Origin, retry: boolean) => Promise<R | undefined>) | undefined,
  report: Report | undefined,
  allowlist?: PluginAllowlist,
): Promise<AttemptResult<R>> {
  const plan = candidate.plan
  const filePlugin = pluginSource(plan.spec) === "file"

  // Deprecated plugin packages are silently ignored because they are now built in.
  if (plan.deprecated) return { retry: false }

  report?.start?.(candidate, retry)

  const resolved = await resolve(plan, kind, allowlist)
  if (!resolved.ok) {
    if (resolved.stage === "missing") {
      // Missing entrypoints are handled separately so callers can still inspect package metadata,
      // for example to load theme files from a tui plugin package that has no code entrypoint.
      if (missing) {
        const value = await missing(resolved.value, candidate.origin, retry)
        if (value !== undefined) return { value, retry: false }
      }
      report?.missing?.(candidate, retry, resolved.value.message, resolved.value)
      return { retry: false }
    }
    report?.error?.(candidate, retry, resolved.stage, resolved.error)
    return { retry: filePlugin && isRetryableResolveError(resolved.stage, resolved.error) }
  }

  const loaded = await load(resolved.value)
  if (!loaded.ok) {
    report?.error?.(candidate, retry, "load", loaded.error, resolved.value)
    return { retry: false }
  }

  // The default behavior is to return the successfully loaded plugin as-is, but callers can
  // provide a finisher to adapt the result into a more specific runtime shape.
  if (!finish) return { value: loaded.value as R, retry: false }
  const value = await finish(loaded.value, candidate.origin, retry)
  return { value, retry: false }
}

type Input<R> = {
  items: ConfigPlugin.Origin[]
  kind: PluginKind
  wait?: () => Promise<void>
  finish?: (load: Loaded, origin: ConfigPlugin.Origin, retry: boolean) => Promise<R | undefined>
  missing?: (value: Missing, origin: ConfigPlugin.Origin, retry: boolean) => Promise<R | undefined>
  report?: Report
}

// Resolve and load all configured plugins in parallel.
//
// If `wait` is provided, file-based plugins with retryable pre-import setup failures are retried
// once after the caller finishes preparing dependencies. Once dynamic import runs, failures are
// treated as permanent for this process because Bun caches failed module resolution.
export async function loadExternal<R = Loaded>(input: Input<R> & { allowlist?: PluginAllowlist }): Promise<R[]> {
  const candidates = input.items.map((origin) => ({ origin, plan: plan(origin.spec) }))

  // Phase 1: Initial attempt for all candidates in parallel
  const out = await Promise.all(
    candidates.map((candidate) => attempt(candidate, input.kind, false, input.finish, input.missing, input.report, input.allowlist)),
  )

  if (input.wait) {
    // Phase 2: Retry only failed file plugins sequentially after dependency wait.
    // The wait function is called lazily — only when we find the first retryable item.
    let deps: Promise<void> | undefined
    for (let i = 0; i < candidates.length; i++) {
      const previous = out[i]
      if (previous?.value !== undefined) continue
      if (!previous?.retry) continue
      const candidate = candidates[i]
      if (!candidate || pluginSource(candidate.plan.spec) !== "file") continue
      deps ??= input.wait()
      await deps
      out[i] = await attempt(candidate, input.kind, true, input.finish, input.missing, input.report, input.allowlist)
    }
  }

  // Drop skipped/failed entries while preserving the successful result order.
  const ready: R[] = []
  for (const item of out) if (item.value !== undefined) ready.push(item.value)
  return ready
}

export * as PluginLoader from "./loader"
