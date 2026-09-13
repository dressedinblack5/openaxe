import { describe, expect, test } from "bun:test"
import { discoveredCodexModels, FALLBACK_CODEX_MODELS } from "@/runtime/catalog"

describe("catalog discovery", () => {
  test("fallback is non-empty and version-tolerant", () => {
    expect(FALLBACK_CODEX_MODELS.length).toBeGreaterThanOrEqual(5)
    for (const m of FALLBACK_CODEX_MODELS) expect(m.id.length).toBeGreaterThan(0)
  })
  test("discovered models excludes visibility hide and has context_window", () => {
    const models = discoveredCodexModels()
    expect(models.length).toBeGreaterThan(0)
    // none should be the hidden review model
    expect(models.some((m) => m.id === "codex-auto-review")).toBe(false)
    expect(models.every((m) => (m.contextLimit ?? 0) > 0)).toBe(true)
  })
})
