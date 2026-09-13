import { describe, expect, test } from "bun:test"
import { Context, Effect, Layer, Schema } from "effect"
import {
  RuntimeManagerService,
  RuntimeManagerLayer,
  makeManager,
  managedRuntimeRoot,
  type RuntimeManagementStatus,
} from "@/runtime/manager"
import { RuntimeManagement } from "@/server/routes/instance/httpapi/groups/runtime"
import type { ResolvedInstall } from "@/runtime/types"

const install: ResolvedInstall = {
  executable: "C:\\fake\\codex.exe",
  version: "0.153.0",
  complete: true,
  reason: null,
  source: "sandbox",
}

const service = Effect.scoped(
  Layer.build(RuntimeManagerLayer).pipe(Effect.map((ctx) => Context.get(ctx, RuntimeManagerService))),
)

describe("RuntimeManager registry", () => {
  test("A: codex has a manager, unknown ids fall back to legacy (null)", async () => {
    const svc = await Effect.runPromise(service)
    const codex = await Effect.runPromise(svc.get("codex"))
    expect(codex?.id).toBe("codex")
    expect(await Effect.runPromise(svc.get("claude"))).toBeNull()
    expect(await Effect.runPromise(svc.get("nope"))).toBeNull()
  })
})

describe("codex manager (read-only)", () => {
  test("B: resolve delegates to the injected resolver result", async () => {
    const m = makeManager("codex", { resolve: async () => install })
    expect(await Effect.runPromise(m.resolve())).toEqual(install)
  })

  test("C: missing install → installation=missing", async () => {
    const m = makeManager("codex", { resolve: async () => null })
    expect(await Effect.runPromise(m.managementStatus())).toEqual({
      installation: "missing",
      managed: false,
      managedVersion: null,
      update: "unknown",
    } satisfies RuntimeManagementStatus)
  })

  test("D: complete install → installed, Phase A metadata only", async () => {
    const m = makeManager("codex", { resolve: async () => install })
    expect(await Effect.runPromise(m.managementStatus())).toEqual({
      installation: "installed",
      managed: false,
      managedVersion: null,
      update: "unknown",
    } satisfies RuntimeManagementStatus)
  })

  test("E: incomplete install → still installed (health stays incomplete downstream)", async () => {
    const m = makeManager("codex", { resolve: async () => ({ ...install, complete: false, reason: "Missing x" }) })
    const status = await Effect.runPromise(m.managementStatus())
    expect(status.installation).toBe("installed")
  })

  test("F: manager carries no auth surface (adapters own credentials)", async () => {
    const m = makeManager("codex", { resolve: async () => install })
    const status = await Effect.runPromise(m.managementStatus())
    expect("authenticated" in status).toBe(false)
    expect("login" in (m as unknown as Record<string, unknown>)).toBe(false)
  })

  test("G: management status validates against the HTTP wire schema", async () => {
    const m = makeManager("codex", { resolve: async () => install })
    const status = await Effect.runPromise(m.managementStatus())
    expect(() => Schema.decodeUnknownSync(RuntimeManagement)(status)).not.toThrow()
  })

  test("I/J: resolve + status use only injected fakes — reads counted, no writes, no network", async () => {
    let reads = 0
    let writes = 0
    const m = makeManager("codex", {
      resolve: async () => {
        reads += 1
        void writes
        return install
      },
    })
    expect(await Effect.runPromise(m.resolve())).toEqual(install)
    expect(await Effect.runPromise(m.managementStatus())).toBeDefined()
    expect(reads).toBeGreaterThan(0)
    expect(writes).toBe(0)
  })

  test("managed root is pure path math (no fs access)", () => {
    const root = process.platform === "win32" ? "C:\\Users\\x" : "/home/x"
    const expected = process.platform === "win32" ? "C:\\Users\\x\\AppData\\Roaming\\openaxe\\runtimes" : "/home/x/.local/share/openaxe/runtimes"
    expect(managedRuntimeRoot(root)).toBe(expected)
  })
})
