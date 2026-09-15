import { describe, expect, test } from "bun:test"
import path from "node:path"
import { Effect, Stream } from "effect"
import {
  codexCandidates,
  requiredCompanions,
  resolveCodexInstall,
  type CodexCandidate,
  type ResolveDeps,
} from "@/runtime/codex/binary"
import { codexExec } from "@/runtime/codex/cli"
import { healthOf } from "@/runtime/status"
import type { Child } from "@/util/process"

// ponytail: absolute fake dir so sibling checks run on every platform.
const dir = path.join(process.cwd(), "fake-codex-install")
const exe = path.join(dir, process.platform === "win32" ? "codex.exe" : "codex")
const companions = requiredCompanions().map((n) => path.join(dir, n))

function deps(over: Partial<{ versions: Record<string, string | null>; files: string[]; candidates: CodexCandidate[] }>): ResolveDeps {
  const versions = over.versions ?? {}
  const files = new Set(over.files ?? [])
  return {
    candidates: over.candidates ?? [{ executable: exe, source: "sandbox" }],
    existsSync: (p) => files.has(p),
    probeVersion: async (e) => versions[e] ?? null,
  }
}

const allFiles = [exe, ...companions]

describe("resolveCodexInstall", () => {
  test("A: nothing versionable → not installed (null)", async () => {
    const res = await resolveCodexInstall(deps({ versions: {}, files: allFiles }))
    expect(res).toBeNull()
  })

  test("B: exe + all companions → complete", async () => {
    const res = await resolveCodexInstall(deps({ versions: { [exe]: "0.153.0" }, files: allFiles }))
    expect(res).toEqual({ executable: exe, version: "0.153.0", complete: true, reason: null, source: "sandbox" })
  })

  test("C: missing code-mode host → incomplete with safe reason", async () => {
    const host = path.join(dir, requiredCompanions()[0]!)
    const res = await resolveCodexInstall(
      deps({ versions: { [exe]: "0.153.0" }, files: allFiles.filter((f) => f !== host) }),
    )
    expect(res?.complete).toBe(false)
    expect(res?.executable).toBe(exe)
    expect(res?.reason).toBe(`Missing ${requiredCompanions()[0]}`)
  })

  test("D/E: each missing companion → incomplete", async () => {
    for (const missing of companions) {
      const res = await resolveCodexInstall(
        deps({ versions: { [exe]: "0.153.0" }, files: allFiles.filter((f) => f !== missing) }),
      )
      expect(res?.complete).toBe(false)
      expect(res?.reason).toBe(`Missing ${path.basename(missing)}`)
    }
  })

  test("F: incomplete sandbox + unverifiable PATH → first incomplete (sandbox) fallback, never blind PATH trust", async () => {
    const res = await resolveCodexInstall(
      deps({
        versions: { [exe]: "0.153.0", codex: "0.153.0" },
        files: [exe],
        candidates: [
          { executable: exe, source: "sandbox" },
          { executable: "codex", source: "path" },
        ],
      }),
    )
    expect(res?.executable).toBe(exe)
    expect(res?.complete).toBe(false)
  })

  test("F2: complete sandbox still wins over PATH (order preserved)", async () => {
    const res = await resolveCodexInstall(
      deps({
        versions: { [exe]: "0.153.0", codex: "0.153.0" },
        files: allFiles,
        candidates: [
          { executable: exe, source: "sandbox" },
          { executable: "codex", source: "path" },
        ],
      }),
    )
    expect(res?.executable).toBe(exe)
    expect(res?.complete).toBe(true)
  })

  test("bare PATH binary that cannot be resolved → incomplete, never complete:true", async () => {
    const res = await resolveCodexInstall(
      deps({ versions: { codex: "0.153.0" }, files: [], candidates: [{ executable: "codex", source: "path" }] }),
    )
    expect(res?.complete).toBe(false)
    expect(res?.reason).toContain("Unverified companions")
  })

  test("PATH binary resolved via PATH lookup with companions → complete", async () => {
    const pathExe = path.join(dir, process.platform === "win32" ? "codex.exe" : "codex")
    const prevPath = process.env.PATH
    process.env.PATH = dir
    try {
      const res = await resolveCodexInstall(
        deps({
          versions: { codex: "0.153.0" },
          files: [pathExe, ...companions],
          candidates: [{ executable: "codex", source: "path" }],
        }),
      )
      expect(res?.executable).toBe("codex")
      expect(res?.complete).toBe(true)
      expect(res?.source).toBe("path")
    } finally {
      if (prevPath === undefined) delete process.env.PATH
      else process.env.PATH = prevPath
    }
  })

  test("PATH binary resolved via PATH lookup but missing companion → incomplete", async () => {
    const pathExe = path.join(dir, process.platform === "win32" ? "codex.exe" : "codex")
    const prevPath = process.env.PATH
    process.env.PATH = dir
    try {
      const res = await resolveCodexInstall(
        deps({
          versions: { codex: "0.153.0" },
          files: [pathExe],
          candidates: [{ executable: "codex", source: "path" }],
        }),
      )
      expect(res?.complete).toBe(false)
      expect(res?.reason).toBe(`Missing ${requiredCompanions()[0]}`)
    } finally {
      if (prevPath === undefined) delete process.env.PATH
      else process.env.PATH = prevPath
    }
  })

  test("candidate order: env → managed → path → sandbox fallback", () => {
    const c = codexCandidates().map((x) => x.source)
    expect(c[0]).toBe(process.env.CODEX_BIN ? "env" : c[0])
    const pathIdx = c.indexOf("path")
    expect(pathIdx).toBeGreaterThanOrEqual(0)
    if (process.platform === "win32") {
      // ponytail: canonical PATH installs beat the sandbox compat fallback.
      expect(c.indexOf("sandbox")).toBeGreaterThan(pathIdx)
      expect(c.at(-1)).toBe("sandbox")
    } else {
      expect(c.at(-1)).toBe("path")
    }
  })
})

describe("healthOf", () => {
  test("complete + authed → ok; incomplete dominates auth", () => {
    expect(healthOf(true, true, true)).toBe("ok")
    expect(healthOf(true, true, false)).toBe("incomplete")
    expect(healthOf(true, false, false)).toBe("incomplete")
    expect(healthOf(true, false, true)).toBe("not_authenticated")
    expect(healthOf(true, "unknown", true)).toBe("unknown")
    expect(healthOf(false, "unknown", true)).toBe("not_installed")
  })
})

describe("single resolution source", () => {
  test("G: stream pins the exact resolved executable", async () => {
    const resolved = await resolveCodexInstall(deps({ versions: { [exe]: "0.153.0" }, files: allFiles }))
    expect(resolved?.executable).toBe(exe)
    let spawned = ""
    const spawner = (cmd: string[]) => {
      spawned = cmd[0]!
      return { spawnError: new Error("stop here") } as unknown as Child
    }
    const stream = codexExec({ cwd: ".", prompt: "hi", executable: resolved!.executable, spawner })
    await Effect.runPromise(Effect.scoped(Stream.runCollect(stream)))
    expect(spawned).toBe(exe)
  })
})
