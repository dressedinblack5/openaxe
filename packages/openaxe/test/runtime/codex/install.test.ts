import { describe, expect, test } from "bun:test"
import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { gzipSync } from "node:zlib"
import {
  InstallError,
  PINNED_CODEX_VERSION,
  distOf,
  extractWanted,
  installCodex,
  isValidInstall,
  metadataUrl,
  planInstall,
  platformSuffix,
  platformVersion,
  requestedVersion,
  verifyIntegrity,
} from "@/runtime/codex/install"
import { managedCandidate, requiredCompanions, resolveCodexInstall } from "@/runtime/codex/binary"
const WANTED = [process.platform === "win32" ? "codex.exe" : "codex", ...requiredCompanions()]

function tmpRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openaxe-install-test-"))
  return dir
}

function rmRoot(dir: string) {
  fs.rmSync(dir, { recursive: true, force: true })
}

/** Minimal tar builder: regular files (+ optional raw entry names for attacks). */
function tarball(entries: Array<{ name: string; data: Uint8Array }>): Uint8Array {
  const parts: Uint8Array[] = []
  for (const e of entries) {
    const header = Buffer.alloc(512, 0)
    const nameBuf = Buffer.from(e.name)
    if (nameBuf.length <= 100) nameBuf.copy(header, 0)
    else {
      // gnu longname entry first
      const lh = Buffer.alloc(512, 0)
      Buffer.from("././@LongLink").copy(lh, 0)
      const sz = Buffer.from(e.name.length.toString(8).padStart(11, "0") + " ")
      sz.copy(lh, 124)
      lh[156] = "L".charCodeAt(0)
      Buffer.from("ustar  ").copy(lh, 257)
      let sum = 0
      for (let i = 0; i < 512; i++) sum += lh[i]!
      Buffer.from(sum.toString(8).padStart(6, "0") + "\0 ").copy(lh, 148)
      parts.push(lh)
      const nb = Buffer.from(e.name + "\0")
      parts.push(nb, Buffer.alloc((512 - (nb.length % 512)) % 512, 0))
    }
    Buffer.from("0000777").copy(header, 100)
    Buffer.from(e.data.length.toString(8).padStart(11, "0") + " ").copy(header, 124)
    header[156] = "0".charCodeAt(0)
    Buffer.from("ustar  ").copy(header, 257)
    let sum = 0
    for (let i = 0; i < 512; i++) sum += header[i]!
    Buffer.from(sum.toString(8).padStart(6, "0") + "\0 ").copy(header, 148)
    parts.push(header)
    parts.push(Buffer.from(e.data), Buffer.alloc((512 - (e.data.length % 512)) % 512, 0))
  }
  parts.push(Buffer.alloc(1024, 0))
  return gzipSync(Buffer.concat(parts)) as unknown as Uint8Array
}

const fileBytes = (s: string) => new Uint8Array(Buffer.from(s))

function fixtureTars(missing: string[] = []): { plat: Uint8Array } {
  const entries = WANTED.filter((w) => !missing.includes(w)).map((w) => ({
    name: `package/vendor/x86_64-pc-windows-msvc/bin/${w}`,
    data: fileBytes(`fake-${w}`),
  }))
  return { plat: tarball(entries) }
}

function integrityOf(bytes: Uint8Array): string {
  return `sha512-${crypto.createHash("sha512").update(bytes).digest("base64")}`
}

function metadataDoc(plat: Uint8Array): { main: unknown } {
  const pv = `${PINNED_CODEX_VERSION}-${platformSuffix()}`
  return {
    main: {
      versions: {
        [PINNED_CODEX_VERSION]: { dist: { tarball: "https://registry.npmjs.org/main.tgz", integrity: integrityOf(fileBytes("main")) } },
        [pv]: { dist: { tarball: "https://registry.npmjs.org/plat.tgz", integrity: integrityOf(plat) } },
      },
    },
  }
}

function requestUrl(input: string | URL | Request): string {
  if (typeof input === "string") return input
  if (input instanceof URL) return input.href
  return input.url
}

function fetchFake(doc: { main: unknown }, plat: Uint8Array, calls: { n: number }) {
  return (async (url: string | URL | Request) => {
    calls.n += 1
    const u = requestUrl(url)
    const json = (v: unknown) => new Response(JSON.stringify(v), { status: 200 })
    const bytes = (b: Uint8Array) => new Response(b as unknown as BodyInit, { status: 200 })
    if (u === "https://registry.npmjs.org/@openai/codex") return json(doc.main)
    if (u === "https://registry.npmjs.org/plat.tgz") return bytes(plat)
    return new Response("nope", { status: 404 })
  }) as unknown as typeof fetch
}

describe("install pipeline units", () => {
  test("requestedVersion pins; arbitrary versions rejected", () => {
    expect(requestedVersion()).toBe(PINNED_CODEX_VERSION)
    expect(requestedVersion(PINNED_CODEX_VERSION)).toBe(PINNED_CODEX_VERSION)
    expect(() => requestedVersion("9.9.9")).toThrow(InstallError)
  })

  test("B: wrong registry host rejected", () => {
    expect(() => metadataUrl("@openai/codex", "evil.example")).toThrow(InstallError)
    expect(() => metadataUrl("@evil/pkg")).toThrow(InstallError)
    expect(metadataUrl("@openai/codex")).toBe("https://registry.npmjs.org/@openai/codex")
  })

  test("A: plan resolves platform package from metadata", async () => {
    const { plat } = fixtureTars()
    const doc = metadataDoc(plat)
    const calls = { n: 0 }
    const plan = await planInstall(fetchFake(doc, plat, calls), PINNED_CODEX_VERSION)
    expect(plan.platformVersion).toBe(`${PINNED_CODEX_VERSION}-${platformSuffix()}`)
    expect(plan.version).toBe(PINNED_CODEX_VERSION)
    expect(platformVersion(doc.main, PINNED_CODEX_VERSION)).toBe(plan.platformVersion)
    expect(distOf(doc.main, plan.platformVersion).tarball).toBe("https://registry.npmjs.org/plat.tgz")
  })

  test("integrity missing/mismatch fails closed", () => {
    const b = fileBytes("x")
    expect(() => verifyIntegrity(b, "")).toThrow(InstallError)
    expect(() => verifyIntegrity(b, "sha256-abc")).toThrow(InstallError)
    expect(() => verifyIntegrity(b, integrityOf(fileBytes("y")))).toThrow(InstallError)
    expect(() => verifyIntegrity(b, integrityOf(b))).not.toThrow()
  })

  test("D: extraction traversal rejected", () => {
    const dir = tmpRoot()
    try {
      const evil = tarball([{ name: "../../evil.exe", data: fileBytes("x") }])
      expect(() => extractWanted(evil, path.join(dir, "out"), new Set(["evil.exe"]))).toThrow(InstallError)
      const abs = tarball([{ name: "/tmp/evil.exe", data: fileBytes("x") }])
      expect(() => extractWanted(abs, path.join(dir, "out2"), new Set(["evil.exe"]))).toThrow(InstallError)
    } finally {
      rmRoot(dir)
    }
  })
})

describe("installCodex", () => {
  test("E: missing codex.exe → fail", async () => {
    const root = tmpRoot()
    try {
      const { plat } = fixtureTars([process.platform === "win32" ? "codex.exe" : "codex"])
      const calls = { n: 0 }
      const err = await installCodex(
        { root, fetchImpl: fetchFake(metadataDoc(plat), plat, calls), runVersion: async () => PINNED_CODEX_VERSION },
      ).then(() => null, (e) => e)
      expect(err).toBeInstanceOf(InstallError)
      expect((err as InstallError).kind).toBe("layout")
    } finally {
      rmRoot(root)
    }
  })

  test("F: each missing companion → fail", async () => {
    for (const missing of requiredCompanions()) {
      const root = tmpRoot()
      try {
        const { plat } = fixtureTars([missing])
        const calls = { n: 0 }
        const err = await installCodex(
          { root, fetchImpl: fetchFake(metadataDoc(plat), plat, calls), runVersion: async () => PINNED_CODEX_VERSION },
        ).then(() => null, (e) => e)
        expect(err).toBeInstanceOf(InstallError)
      } finally {
        rmRoot(root)
      }
    }
  })

  test("C: integrity mismatch → fail, staging removed, current.json untouched", async () => {
    const root = tmpRoot()
    try {
      fs.writeFileSync(path.join(root, "current.json"), JSON.stringify({ version: "0.152.0" }))
      const { plat } = fixtureTars()
      const doc = metadataDoc(plat) as {
        main: { versions: Record<string, { dist: { integrity: string } }> }
      }
      doc.main.versions[`${PINNED_CODEX_VERSION}-${platformSuffix()}`]!.dist.integrity = integrityOf(fileBytes("tampered"))
      const calls = { n: 0 }
      const err = await installCodex(
        { root, fetchImpl: fetchFake(doc, plat, calls), runVersion: async () => PINNED_CODEX_VERSION },
      ).then(() => null, (e) => e)
      expect(err).toBeInstanceOf(InstallError)
      expect((err as InstallError).kind).toBe("integrity")
      expect(fs.existsSync(path.join(root, ".staging"))).toBe(false)
      expect(JSON.parse(fs.readFileSync(path.join(root, "current.json"), "utf8"))).toEqual({ version: "0.152.0" })
    } finally {
      rmRoot(root)
    }
  })

  test("G: version probe mismatch → fail", async () => {
    const root = tmpRoot()
    try {
      const { plat } = fixtureTars()
      const calls = { n: 0 }
      const err = await installCodex(
        { root, fetchImpl: fetchFake(metadataDoc(plat), plat, calls), runVersion: async () => "0.0.0" },
      ).then(() => null, (e) => e)
      expect(err).toBeInstanceOf(InstallError)
      expect((err as InstallError).kind).toBe("validation")
    } finally {
      rmRoot(root)
    }
  })

  test("H: success → version dir, manifest, current.json, valid", async () => {
    const root = tmpRoot()
    try {
      const { plat } = fixtureTars()
      const calls = { n: 0 }
      const res = await installCodex(
        { root, fetchImpl: fetchFake(metadataDoc(plat), plat, calls), runVersion: async () => PINNED_CODEX_VERSION },
      )
      expect(res.ok).toBe(true)
      expect(res.version).toBe(PINNED_CODEX_VERSION)
      expect(fs.existsSync(path.join(root, PINNED_CODEX_VERSION, "manifest.json"))).toBe(true)
      expect(JSON.parse(fs.readFileSync(path.join(root, "current.json"), "utf8"))).toEqual({ version: PINNED_CODEX_VERSION })
      expect(isValidInstall(root, PINNED_CODEX_VERSION)).toBe(true)
      expect(fs.existsSync(path.join(root, ".staging"))).toBe(false)
    } finally {
      rmRoot(root)
    }
  })

  test("I: idempotent reinstall → no redownload", async () => {
    const root = tmpRoot()
    try {
      const { plat } = fixtureTars()
      const calls = { n: 0 }
      await installCodex(
        { root, fetchImpl: fetchFake(metadataDoc(plat), plat, calls), runVersion: async () => PINNED_CODEX_VERSION },
      )
      const before = calls.n
      const res = await installCodex(
        { root, fetchImpl: fetchFake(metadataDoc(plat), plat, calls), runVersion: async () => { throw new Error("must not probe") } },
      )
      expect(res.ok).toBe(true)
      expect(calls.n).toBe(before)
    } finally {
      rmRoot(root)
    }
  })

  test("J: concurrent install → second gets busy", async () => {
    const root = tmpRoot()
    try {
      const { plat } = fixtureTars()
      const calls = { n: 0 }
      const slowFetch = fetchFake(metadataDoc(plat), plat, calls)
      const blockingFetch = (async (u: string | URL | Request) => {
        if (requestUrl(u).endsWith(".tgz")) await new Promise((r) => setTimeout(r, 1500))
        return slowFetch(u)
      }) as unknown as typeof fetch
      const first = installCodex({ root, fetchImpl: blockingFetch, runVersion: async () => PINNED_CODEX_VERSION })
      await new Promise((r) => setTimeout(r, 200))
      const err = await installCodex(
        { root, fetchImpl: fetchFake(metadataDoc(plat), plat, calls), runVersion: async () => PINNED_CODEX_VERSION },
      ).then(() => null, (e) => e)
      expect(err).toBeInstanceOf(InstallError)
      expect((err as InstallError).kind).toBe("busy")
      await first
    } finally {
      rmRoot(root)
    }
  })

  test("O: writes stay under root", async () => {
    const parent = tmpRoot()
    const root = path.join(parent, "managed")
    try {
      const { plat } = fixtureTars()
      const calls = { n: 0 }
      await installCodex(
        { root, fetchImpl: fetchFake(metadataDoc(plat), plat, calls), runVersion: async () => PINNED_CODEX_VERSION },
      )
      const walk = (d: string): string[] =>
        fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => {
          const p = path.join(d, e.name)
          return e.isDirectory() ? walk(p) : [p]
        })
      for (const f of walk(parent)) expect(f.startsWith(root)).toBe(true)
    } finally {
      rmRoot(parent)
    }
  })
})

describe("resolution with managed installs", () => {
  test("K: external still resolves when no managed install", async () => {
    const sandboxExe = "C:\\fake\\.codex\\.sandbox-bin\\codex.exe"
    const res = await resolveCodexInstall({
      candidates: [{ executable: sandboxExe, source: "sandbox" }],
      existsSync: () => true,
      probeVersion: async () => "0.153.0",
    })
    expect(res?.source).toBe("sandbox")
    expect(res?.complete).toBe(true)
  })

  test("L: activated managed install wins over fallback", async () => {
    const root = tmpRoot()
    try {
      const { plat } = fixtureTars()
      const calls = { n: 0 }
      const installed = await installCodex(
        { root, fetchImpl: fetchFake(metadataDoc(plat), plat, calls), runVersion: async () => PINNED_CODEX_VERSION },
      )
      const found = managedCandidate(root)
      expect(found?.source).toBe("managed")
      expect(found?.executable).toBe(installed.executable)
      const res = await resolveCodexInstall({
        candidates: [found!, { executable: "C:\\fake\\codex.exe", source: "sandbox" }],
        existsSync: (p) => fs.existsSync(p),
        probeVersion: async () => "0.153.0",
      })
      expect(res?.source).toBe("managed")
    } finally {
      rmRoot(root)
    }
  })

  test("M: CODEX_BIN env still first over managed", async () => {
    const res = await resolveCodexInstall({
      candidates: [
        { executable: "C:\\custom\\codex.exe", source: "env" },
        { executable: "C:\\managed\\codex.exe", source: "managed" },
      ],
      existsSync: () => true,
      probeVersion: async () => "0.153.0",
    })
    expect(res?.source).toBe("env")
  })

  test("N: failed install leaves external resolution intact", async () => {
    const root = tmpRoot()
    try {
      const { plat } = fixtureTars()
      const calls = { n: 0 }
      await installCodex(
        { root, fetchImpl: fetchFake(metadataDoc(plat), plat, calls), runVersion: async () => "0.0.0" },
      ).then(() => null, (e) => e)
      expect(managedCandidate(root)).toBeNull()
      const res = await resolveCodexInstall({
        candidates: [{ executable: "C:\\fake\\codex.exe", source: "sandbox" }],
        existsSync: () => true,
        probeVersion: async () => "0.153.0",
      })
      expect(res?.source).toBe("sandbox")
    } finally {
      rmRoot(root)
    }
  })
})
