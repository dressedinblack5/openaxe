import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"
import type { RuntimeExtension } from "./types.js"

// ponytail: discovery is best-effort and never reads auth.json — only the
// public models_cache.json written by the Codex installer. Falls back to a
// small hardcoded set when the cache is absent or unreadable (CI, fresh
// install, version skew). Tolerates unknown cache shapes.

interface RuntimeModelSpec {
  /** Short model id (e.g. "gpt-5.2-codex"). */
  readonly id: string
  /** Human label: "gpt-5.2-codex (Codex CLI)". */
  readonly label: string
  /** Context window limit. */
  readonly contextLimit?: number
  /** Output token limit. */
  readonly outputLimit?: number
}

interface RuntimeCatalogSpec {
  /** Runtime adapter id — must match RuntimeAdapter.id (e.g. "codex"). */
  readonly adapterId: string
  /** Human label for the provider row: "Codex Runtime". */
  readonly label: string
  /** Models this runtime serves. */
  readonly models: ReadonlyArray<RuntimeModelSpec>
}

/** Fallback when models_cache.json is absent (CI, fresh install, version skew) — isolated. */
const FALLBACK_CODEX_MODELS: ReadonlyArray<RuntimeModelSpec> = [
  { id: "gpt-5.6-sol", label: "gpt-5.6-sol (Codex CLI)", contextLimit: 272000, outputLimit: 32000 },
  { id: "gpt-5.6-terra", label: "gpt-5.6-terra (Codex CLI)", contextLimit: 272000, outputLimit: 32000 },
  { id: "gpt-5.6-luna", label: "gpt-5.6-luna (Codex CLI)", contextLimit: 272000, outputLimit: 32000 },
  { id: "gpt-5.5", label: "gpt-5.5 (Codex CLI)", contextLimit: 272000, outputLimit: 32000 },
  { id: "gpt-5.4", label: "gpt-5.4 (Codex CLI)", contextLimit: 272000, outputLimit: 32000 },
  { id: "gpt-5.4-mini", label: "gpt-5.4-mini (Codex CLI)", contextLimit: 272000, outputLimit: 32000 },
]

const FALLBACK_CLAUDE_MODELS: ReadonlyArray<RuntimeModelSpec> = [
  { id: "claude-sonnet-4-6", label: "claude-sonnet-4-6 (Claude Code)", contextLimit: 200000, outputLimit: 32000 },
  { id: "claude-opus-4-1", label: "claude-opus-4-1 (Claude Code)", contextLimit: 200000, outputLimit: 32000 },
  { id: "claude-sonnet-3-5", label: "claude-sonnet-3-5 (Claude Code)", contextLimit: 200000, outputLimit: 32000 },
]

function discoveredCodexModels(): ReadonlyArray<RuntimeModelSpec> {
  try {
    const cachePath = path.join(os.homedir(), ".codex", "models_cache.json")
    if (!fs.existsSync(cachePath)) return FALLBACK_CODEX_MODELS
    const raw = fs.readFileSync(cachePath, "utf8")
    const parsed = JSON.parse(raw) as { models?: Array<Record<string, unknown>> }
    if (!Array.isArray(parsed.models) || parsed.models.length === 0) return FALLBACK_CODEX_MODELS
    const out: RuntimeModelSpec[] = []
    for (const m of parsed.models) {
      const slug = typeof m.slug === "string" ? m.slug : ""
      if (!slug) continue
      // Only surface models the CLI lists for selection; hide internal/review models.
      const visibility = typeof m.visibility === "string" ? m.visibility : "list"
      if (visibility === "hide") continue
      const displayName = typeof m.display_name === "string" ? m.display_name : slug
      const ctx = typeof m.context_window === "number" ? m.context_window : 272000
      // ponytail: models_cache has no output limit — reuse 32k default, tolerates unknown shape
      out.push({ id: slug, label: `${displayName} (${slug} via Codex CLI)`, contextLimit: ctx, outputLimit: 32000 })
    }
    return out.length ? out : FALLBACK_CODEX_MODELS
  } catch {
    return FALLBACK_CODEX_MODELS
  }
}

/**
 * Catalog specs for all known runtimes.
 * Codex models come from models_cache.json (never auth.json) when present.
 * Claude models are hardcoded (no cache discovery).
 */
function runtimeCatalogs(): ReadonlyArray<RuntimeCatalogSpec> {
  return [
    {
      adapterId: "codex",
      label: "Codex Runtime",
      models: discoveredCodexModels(),
    },
    {
      adapterId: "claude",
      label: "Claude Code",
      models: FALLBACK_CLAUDE_MODELS,
    },
  ]
}

/**
 * Build a provider `Info` object for one runtime adapter.
 * Uses a pseudo-provider id (`runtime:<adapterId>`) so the model picker
 * can route `runtime:` prefixed models to the correct adapter.
 */
function buildRuntimeInfo(spec: RuntimeCatalogSpec): {
  id: string
  info: Record<string, unknown>
} {
  const providerId = `runtime:${spec.adapterId}`
  const models: Record<string, unknown> = {}

  for (const m of spec.models) {
    const fullId = `runtime:${spec.adapterId}:${m.id}`
    models[fullId] = {
      id: ModelV2.ID.make(fullId),
      providerID: ProviderV2.ID.make(providerId),
      api: { id: m.id, url: "", npm: "@opencode-ai/llm" },
      name: m.label,
      capabilities: {
        temperature: false,
        reasoning: false,
        toolcall: true,
        attachment: true,
        input: { text: true, audio: false, image: false, video: false, pdf: false },
        output: { text: true, audio: false, image: false, video: false, pdf: false },
        interleaved: false,
      },
      cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
      limit: { context: m.contextLimit ?? 200000, output: m.outputLimit ?? 32000 },
      status: "active" as const,
      options: {},
      headers: {},
      release_date: "",
    }
  }

  return {
    id: providerId,
    info: {
      id: ProviderV2.ID.make(providerId),
      name: spec.label,
      source: "custom" as const,
      env: [],
      options: {},
      models,
    },
  }
}

/**
 * Register all known runtime providers into the catalog and providers maps.
 * Call this INSIDE the ProviderService InstanceState.make closure, after
 * plugin providers are registered and before catalog pruning.
 *
 * @param catalog - mutable catalog map (Record<ProviderV2.ID, Info>)
 * @param providers - mutable providers map (Record<ProviderV2.ID, Info>)
 * @param extensions - registered runtime extensions (from RuntimeExtensionService.list())
 */
export function registerRuntimeCatalog(
  catalog: Record<string, unknown>,
  providers: Record<string, unknown>,
  extensions: ReadonlyArray<RuntimeExtension>,
): void {
  const registeredIds = new Set(extensions.map((e) => e.id))

  for (const spec of runtimeCatalogs()) {
    if (!registeredIds.has(spec.adapterId)) continue

    const { id, info } = buildRuntimeInfo(spec)
    catalog[id] = info
    providers[ProviderV2.ID.make(id)] = info as never
  }
}

export { FALLBACK_CODEX_MODELS, discoveredCodexModels }
