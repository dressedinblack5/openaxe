import { describe, expect } from "bun:test"
import { Effect, Layer, Stream } from "effect"
import * as TestConsole from "effect/testing/TestConsole"
import { testEffect } from "../lib/effect"
import { TestConfig } from "../fixture/config"
import { RuntimeExtensionService, RuntimeExtensionLayer } from "@/runtime/extension"
import { RuntimePermissionDeniedError } from "@/runtime/errors"
import type { AuthStatus, RuntimeDefinition, RuntimeExtension } from "@/runtime/types"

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

const pluginDefinition = (id: string, checkAuth: () => Promise<AuthStatus>): RuntimeDefinition => ({
  id,
  label: `${id} runtime`,
  models: ["m1"],
  checkAuth,
  stream: () => Stream.empty,
})

const withPermission = (runtime: unknown) =>
  testEffect(
    Layer.mergeAll(
      RuntimeExtensionLayer,
      TestConfig.layer({ get: () => Effect.succeed({ permission: { runtime } }) as never }),
    ),
  )

describe("registerDefinition permission gating", () => {
  withPermission({ other: "allow" }).effect("object form denies non-listed runtimes", () =>
    Effect.gen(function* () {
      const ext = yield* RuntimeExtensionService
      const err = yield* ext.registerDefinition(pluginDefinition("my-runtime", async () => true)).pipe(Effect.flip)
      expect(err).toBeInstanceOf(RuntimePermissionDeniedError)
    }),
  )

  withPermission({ "my-runtime": "allow" }).effect("object form allows the listed runtime", () =>
    Effect.gen(function* () {
      const ext = yield* RuntimeExtensionService
      yield* ext.registerDefinition(pluginDefinition("my-runtime", async () => true))
      const got = yield* ext.get("my-runtime")
      expect(got.id).toBe("my-runtime")
    }),
  )

  withPermission({ "*": "allow" }).effect("wildcard allows any runtime", () =>
    Effect.gen(function* () {
      const ext = yield* RuntimeExtensionService
      yield* ext.registerDefinition(pluginDefinition("my-runtime", async () => true))
      const got = yield* ext.get("my-runtime")
      expect(got.id).toBe("my-runtime")
    }),
  )

  withPermission({ "*": "allow", "my-runtime": "deny" }).effect("specific deny beats wildcard allow", () =>
    Effect.gen(function* () {
      const ext = yield* RuntimeExtensionService
      const err = yield* ext.registerDefinition(pluginDefinition("my-runtime", async () => true)).pipe(Effect.flip)
      expect(err).toBeInstanceOf(RuntimePermissionDeniedError)
    }),
  )

  withPermission({ "my-runtime": "allow" }).effect("checkAuth throw degrades to unknown with logged cause", () =>
    Effect.gen(function* () {
      const ext = yield* RuntimeExtensionService
      yield* ext.registerDefinition(
        pluginDefinition("my-runtime", async () => {
          throw new Error("auth-boom")
        }),
      )
      const got = yield* ext.get("my-runtime")
      expect(yield* got.runtime.checkAuth()).toBe("unknown")
      const lines = yield* TestConsole.logLines
      expect(lines.join("\n")).toContain("auth-boom")
    }),
  )
})
