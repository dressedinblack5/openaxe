import { describe, expect } from "bun:test"
import { Effect, Stream } from "effect"
import { testEffect } from "../lib/effect"
import { RuntimeExtensionService, RuntimeExtensionLayer } from "@/runtime/extension"
import type { RuntimeExtension } from "@/runtime/types"

const it = testEffect(RuntimeExtensionLayer)

const fakeExtension = (id: string, label: string): RuntimeExtension => ({
  id,
  label,
  runtime: {
    id,
    label,
    models: [],
    checkAuth: () => Effect.succeed("unknown" as const),
    stream: () => Stream.empty,
  },
})

describe("RuntimeExtensionService", () => {
  it.effect("is seeded with the bundled codex runtime", () =>
    Effect.gen(function* () {
      const ext = yield* RuntimeExtensionService
      const list = yield* ext.list()
      const ids = list.map((e) => e.id)
      expect(ids).toContain("codex")
      const codex = yield* ext.get("codex")
      expect(codex.label).toBe("Codex CLI")
      expect(codex.runtime.id).toBe("codex")
    }),
  )

  it.effect("register adds a new extension", () =>
    Effect.gen(function* () {
      const ext = yield* RuntimeExtensionService
      yield* ext.register(fakeExtension("fake", "Fake Runtime"))
      const got = yield* ext.get("fake")
      expect(got.id).toBe("fake")
      expect(got.label).toBe("Fake Runtime")
    }),
  )

  it.effect("register with a duplicate id defects", () =>
    Effect.gen(function* () {
      const ext = yield* RuntimeExtensionService
      const exit = yield* ext.register(fakeExtension("codex", "Codex Runtime")).pipe(Effect.exit)
      expect(exit._tag).toBe("Failure")
    }),
  )

  it.effect("get with an unknown id defects", () =>
    Effect.gen(function* () {
      const ext = yield* RuntimeExtensionService
      const exit = yield* ext.get("does-not-exist").pipe(Effect.exit)
      expect(exit._tag).toBe("Failure")
    }),
  )
})
