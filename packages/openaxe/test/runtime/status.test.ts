import { describe, expect } from "bun:test"
import { Effect, Layer, Stream } from "effect"
import * as TestConsole from "effect/testing/TestConsole"
import { testEffect } from "../lib/effect"
import { RuntimeExtensionService, RuntimeExtensionLayer } from "@/runtime/extension"
import { RuntimeStatusService, RuntimeStatusLayer } from "@/runtime/status"
import type { RuntimeExtension } from "@/runtime/types"

const it = testEffect(
  Layer.mergeAll(RuntimeExtensionLayer, RuntimeStatusLayer.pipe(Layer.provide(RuntimeExtensionLayer))),
)

const fakeExtension = (ext: RuntimeExtension): RuntimeExtension => ext

describe("RuntimeStatusService failure causes", () => {
  it.effect("auth defect degrades to unknown with logged cause and healthDetail", () =>
    Effect.gen(function* () {
      const ext = yield* RuntimeExtensionService
      yield* ext.register(
        fakeExtension({
          id: "fake-probe",
          label: "Fake Probe",
          runtime: {
            id: "fake-probe",
            label: "Fake Probe",
            models: ["m"],
            checkAuth: () => Effect.die(new Error("auth-boom")),
            resolveInstall: () =>
              Effect.succeed({
                executable: "/fake/codex",
                version: "1.2.3",
                complete: true,
                reason: null,
                source: "env",
              }),
            stream: () => Stream.empty,
          },
        }),
      )
      const status = yield* RuntimeStatusService
      const got = yield* status.get("fake-probe")
      expect(got.installed).toBe(true)
      expect(got.authenticated).toBe("unknown")
      expect(got.health).toBe("unknown")
      expect(got.healthDetail).toContain("fake-probe")
      const lines = yield* TestConsole.logLines
      expect(lines.join("\n")).toContain("auth-boom")
    }),
  )

  it.effect("version probe failure exposes detail instead of bare unknown", () =>
    Effect.gen(function* () {
      const ext = yield* RuntimeExtensionService
      yield* ext.register(
        fakeExtension({
          id: "fake-nobin",
          label: "Fake Nobin",
          runtime: {
            id: "fake-nobin",
            label: "Fake Nobin",
            models: ["m"],
            checkAuth: () => Effect.succeed(false),
            binaries: () => ["definitely-not-a-real-binary-xyz"],
            stream: () => Stream.empty,
          },
        }),
      )
      const status = yield* RuntimeStatusService
      const got = yield* status.get("fake-nobin")
      expect(got.installed).toBe(false)
      expect(got.health).toBe("not_installed")
      expect(got.healthDetail).toContain("Version probe failed")
    }),
  )
})
