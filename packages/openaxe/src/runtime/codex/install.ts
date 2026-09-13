import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { gunzipSync } from "node:zlib"
import { Flock } from "@opencode-ai/core/util/flock"
import { codexManagedRoot, readCurrent, requiredCompanions } from "./binary"

// ponytail: Phase B installs ONE pinned Codex via official npm-registry
// tarballs only. No npm CLI, no shell, no PATH/global mutation, no writes
// outside the managed root. All network/fs boundaries are injectable for tests.

export const PINNED_CODEX_VERSION = "0.154.0"
export const REGISTRY_HOST = "registry.npmjs.org"
const MAIN_PACKAGE = "@openai/codex"

const METADATA_BYTES = 16 * 1024 * 1024
const TARBALL_BYTES = 400 * 1024 * 1024
const FETCH_TIMEOUT_MS = 600_000
const VERSION_TIMEOUT_MS = 10_000

export type InstallErrorKind = "busy" | "unsupported" | "fetch" | "integrity" | "layout" | "validation" | "io"

export class InstallError extends Error {
  readonly kind: InstallErrorKind
  constructor(kind: InstallErrorKind, message: string) {
    super(message)
    this.kind = kind
  }
}

export interface InstallResult {
  readonly ok: true
  readonly version: string
  readonly executable: string
}

export interface ManifestFile {
  readonly name: string
  readonly sha256: string
}

export interface InstallManifest {
  readonly id: string
  readonly version: string
  readonly sources: ReadonlyArray<string>
  readonly installedAt: string
  readonly files: ReadonlyArray<ManifestFile>
}

export interface InstallEnv {
  /** Managed codex root: <data>/runtimes/codex */
  readonly root: string
  readonly fetchImpl?: typeof fetch
  readonly runVersion?: (executable: string) => Promise<string | null>
  readonly now?: () => string
  readonly uuid?: () => string
  readonly withLock?: <T>(key: string, fn: () => Promise<T>, dir: string) => Promise<T>
}

/** Pinned supported version for Phase B (no latest-tracking yet). */
export function requestedVersion(version?: string): string {
  if (!version) return PINNED_CODEX_VERSION
  if (version !== PINNED_CODEX_VERSION) {
    throw new InstallError("unsupported", `Unsupported Codex version "${version}" (supported: ${PINNED_CODEX_VERSION})`)
  }
  return version
}

/** Registry metadata URL — host and package are code-controlled, never user input. */
export function metadataUrl(pkg: string, host = REGISTRY_HOST): string {
  if (host !== REGISTRY_HOST) throw new InstallError("fetch", "Unexpected registry host")
  if (pkg !== MAIN_PACKAGE && !/^@openai\/codex-[a-z0-9-]+$/.test(pkg)) {
    throw new InstallError("fetch", "Unexpected package name")
  }
  return `https://${host}/${pkg}`
}

async function fetchBounded(fetchImpl: typeof fetch, url: string, maxBytes: number): Promise<Uint8Array> {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS)
  try {
    const res = await fetchImpl(url, { signal: ctrl.signal })
    if (!res.ok) throw new InstallError("fetch", `Download failed (HTTP ${res.status})`)
    const buf = new Uint8Array(await res.arrayBuffer())
    if (buf.length > maxBytes) throw new InstallError("fetch", "Download exceeds size bound")
    if (buf.length === 0) throw new InstallError("fetch", "Empty download")
    return buf
  } catch (err) {
    if (err instanceof InstallError) throw err
    throw new InstallError("fetch", "Failed to download runtime")
  } finally {
    clearTimeout(timer)
  }
}

interface DistInfo {
  readonly tarball: string
  readonly integrity: string
}

export function distOf(meta: unknown, version: string): DistInfo {
  const doc = meta as { versions?: Record<string, { dist?: { tarball?: unknown; integrity?: unknown } }> }
  const dist = doc.versions?.[version]?.dist
  if (typeof dist?.tarball !== "string" || typeof dist?.integrity !== "string" || !dist.integrity) {
    throw new InstallError("fetch", "Runtime metadata incomplete")
  }
  const url = new URL(dist.tarball)
  if (url.protocol !== "https:" || url.hostname !== REGISTRY_HOST) throw new InstallError("fetch", "Unexpected tarball host")
  return { tarball: dist.tarball, integrity: dist.integrity }
}

/** Platform suffix for the running OS/arch (matches official publish layout). */
export function platformSuffix(): string {
  if (process.platform === "win32") return "win32-x64"
  if (process.platform === "darwin") return process.arch === "arm64" ? "darwin-arm64" : "darwin-x64"
  return "linux-x64"
}

/**
 * Platform version published under the SAME @openai/codex metadata doc
 * (e.g. "0.153.0-win32-x64"). Verified present in the doc — never hardcoded
 * as a URL, never a separate package fetch.
 */
export function platformVersion(meta: unknown, version: string): string {
  const doc = meta as { versions?: Record<string, unknown> }
  const pv = `${version}-${platformSuffix()}`
  if (!doc.versions || typeof doc.versions[pv] !== "object" || doc.versions[pv] === null) {
    throw new InstallError("layout", "Runtime package incomplete")
  }
  return pv
}

/** Verify npm sha512 integrity BEFORE extraction. Missing integrity fails closed. */
export function verifyIntegrity(bytes: Uint8Array, integrity: string): void {
  const m = /^sha512-([A-Za-z0-9+/=]+)$/.exec(integrity)
  if (!m) throw new InstallError("integrity", "Integrity verification failed")
  const actual = crypto.createHash("sha512").update(bytes).digest("base64")
  if (actual !== m[1]) throw new InstallError("integrity", "Integrity verification failed")
}

function readCString(buf: Uint8Array, off: number, len: number): string {
  let end = off
  while (end < off + len && buf[end] !== 0) end += 1
  return Buffer.from(buf.subarray(off, end)).toString("utf8")
}

/**
 * Minimal tar extractor: regular files only, containment-enforced, no shell.
 * Handles ustar/gnu + longname ("L") entries; skips symlinks/hardlinks/devs.
 * Wanted files are matched by basename and flattened into destDir.
 */
export function extractWanted(gzBytes: Uint8Array, destDir: string, wanted: ReadonlySet<string>): string[] {
  let tar: Uint8Array
  try {
    tar = new Uint8Array(gunzipSync(gzBytes))
  } catch {
    throw new InstallError("layout", "Runtime package incomplete")
  }
  fs.mkdirSync(destDir, { recursive: true })
  const kept: string[] = []
  let off = 0
  let longName: string | null = null
  const text = (b: Uint8Array, o: number, l: number) => readCString(b, o, l)
  while (off + 512 <= tar.length) {
    const header = tar.subarray(off, off + 512)
    if (header.every((b) => b === 0)) break
    let name = text(header, 0, 100)
    const prefix = text(header, 345, 155)
    if (prefix) name = `${prefix}/${name}`
    const size = parseInt(text(header, 124, 12).trim() || "0", 8)
    const type = String.fromCharCode(header[156] ?? 0)
    if (!Number.isFinite(size) || size < 0) throw new InstallError("layout", "Runtime package incomplete")
    off += 512
    const data = tar.subarray(off, off + size)
    if (data.length < size) throw new InstallError("layout", "Runtime package incomplete")
    off += Math.ceil(size / 512) * 512
    if (type === "L") {
      longName = Buffer.from(data).toString("utf8").replace(/\0.*$/, "")
      continue
    }
    if (longName) {
      name = longName
      longName = null
    }
    // ponytail: only regular files land on disk; everything else is skipped.
    if (type !== "0" && type !== "\0") continue
    const base = path.win32.basename(name.replace(/\//g, "\\"))
    if (!wanted.has(base)) continue
    // ponytail: containment gate — reject absolute/drive/parent escapes even
    // though output is basename-flattened (defense in depth + test seam).
    if (/^[a-zA-Z]:/.test(name) || name.startsWith("/") || name.split("/").includes("..")) {
      throw new InstallError("layout", "Runtime package unsafe")
    }
    fs.writeFileSync(path.join(destDir, base), data)
    kept.push(base)
  }
  return kept
}

function sha256File(p: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex")
}

function defaultRunVersion(executable: string): Promise<string | null> {
  return import("@/util/process").then(({ run }) =>
    run([executable, "--version"], { nothrow: true, timeout: VERSION_TIMEOUT_MS })
      .then((res) => {
        if (res.code !== 0) return null
        const m = /(\d+\.\d+\.\d+)/.exec(res.stdout.toString())
        return m?.[1] ?? null
      })
      .catch(() => null),
  )
}

/** Read the active managed version pointer (null when absent/invalid). */
export { readCurrent }

/** Default managed root under the platform data dir (Global.Path.data convention). */
export function defaultRoot(): string {
  return codexManagedRoot()
}

export interface InstallPlan {
  readonly version: string
  readonly platformVersion: string
  readonly tarball: string
  readonly integrity: string
}

/** Resolve the platform tarball from the main metadata doc (no second fetch). */
export async function planInstall(fetchImpl: typeof fetch, version: string): Promise<InstallPlan> {
  const meta = await fetchJson(fetchImpl, metadataUrl(MAIN_PACKAGE))
  const pv = platformVersion(meta, version)
  const dist = distOf(meta, pv)
  return { version, platformVersion: pv, tarball: dist.tarball, integrity: dist.integrity }
}

async function downloadVerified(fetchImpl: typeof fetch, tarball: string, integrity: string): Promise<Uint8Array> {
  const url = new URL(tarball)
   if (url.protocol !== "https:" || url.hostname !== REGISTRY_HOST) throw new InstallError("fetch", "Unexpected tarball host")
   const bytes = await fetchBounded(fetchImpl, tarball, TARBALL_BYTES)
   verifyIntegrity(bytes, integrity)
   return bytes
}

/**
 * Full managed install: metadata → download → verify → extract → validate →
 * activate. Idempotent for a valid same-version install. Never touches
 * ~/.codex, PATH, or npm globals. Staging is removed on every failure path.
 */
export async function installCodex(env: InstallEnv, requested?: string): Promise<InstallResult> {
  const version = requestedVersion(requested)
  const fetchImpl = env.fetchImpl ?? fetch
  const runVersion = env.runVersion ?? defaultRunVersion
  const now = env.now ?? (() => new Date().toISOString())
  const uuid = env.uuid ?? (() => crypto.randomUUID())
  const lock = env.withLock ?? (<T>(key: string, fn: () => Promise<T>, dir: string) => Flock.withLock(key, fn, { dir, timeoutMs: 0 }).catch((err) => {
    if (/Timed out waiting for lock/.test(String(err))) throw new InstallError("busy", "Installation already in progress")
    throw err
  }))

  const binName = process.platform === "win32" ? "codex.exe" : "codex"
  const wanted = new Set([binName, ...requiredCompanions()])
  const versionDir = path.join(env.root, version)
  const lockDir = path.join(env.root, ".locks")

  return lock("runtime-codex-install", async () => {
    // ponytail: idempotent fast path — valid existing install wins, broken
    // existing content is never trusted (removed + reinstalled below).
    if (isValidInstall(env.root, version, wanted)) {
      return { ok: true as const, version, executable: path.join(versionDir, "bin", binName) }
    }
    if (fs.existsSync(versionDir)) fs.rmSync(versionDir, { recursive: true, force: true })

    const staging = path.join(env.root, ".staging", uuid())
    const cleanup = () => {
      fs.rmSync(staging, { recursive: true, force: true })
      // ponytail: remove the now-empty .staging parent so failed installs
      // leave no trace (rmdir only succeeds when empty).
      try {
        fs.rmdirSync(path.join(env.root, ".staging"))
      } catch {
        // other staged installs in flight — leave the parent alone
      }
    }
    try {
      fs.mkdirSync(staging, { recursive: true })
      const plan = await planInstall(fetchImpl, version)
      const platBytes = await downloadVerified(fetchImpl, plan.tarball, plan.integrity)
      const binDir = path.join(staging, "bin")
      // ponytail: single self-contained platform tarball — locate the
      // required binaries by basename, never trust internal layout.
      const kept = new Set(extractWanted(platBytes, binDir, wanted))
      const missing = [...wanted].filter((w) => !kept.has(w))
      if (missing.length > 0) throw new InstallError("layout", "Runtime package incomplete")
      const executable = path.join(binDir, binName)
      try {
        if (process.platform !== "win32") fs.chmodSync(executable, 0o755)
      } catch {
        throw new InstallError("io", "Installation failed")
      }
      const probed = await runVersion(executable).catch(() => null)
      if (probed !== version) throw new InstallError("validation", "Runtime validation failed")
      const absent = requiredCompanions().filter((n) => !safeExists(path.join(binDir, n)))
      if (absent.length > 0) throw new InstallError("validation", `Missing ${absent[0]}`)
      const files: ManifestFile[] = [...wanted].map((name) => ({ name, sha256: sha256File(path.join(binDir, name)) }))
      const manifest: InstallManifest = {
        id: "codex",
        version,
        sources: [new URL(plan.tarball).pathname],
        installedAt: now(),
        files,
      }
      fs.writeFileSync(path.join(staging, "manifest.json"), JSON.stringify(manifest, null, 2))
      fs.mkdirSync(path.join(versionDir, "bin"), { recursive: true })
      // ponytail: move validated staging into place, then flip the pointer
      // atomically — current.json never references incomplete content.
      for (const name of wanted) fs.renameSync(path.join(binDir, name), path.join(versionDir, "bin", name))
      fs.renameSync(path.join(staging, "manifest.json"), path.join(versionDir, "manifest.json"))
      const pointer = path.join(env.root, "current.json")
      const tmpPointer = `${pointer}.${uuid()}.tmp`
      fs.writeFileSync(tmpPointer, JSON.stringify({ version }))
      fs.renameSync(tmpPointer, pointer)
      cleanup()
      return { ok: true as const, version, executable: path.join(versionDir, "bin", binName) }
    } catch (err) {
      cleanup()
      if (err instanceof InstallError) throw err
      throw new InstallError("io", "Installation failed")
    }
  }, lockDir)
}

async function fetchJson(fetchImpl: typeof fetch, url: string): Promise<unknown> {
  return JSON.parse(Buffer.from(await fetchBounded(fetchImpl, url, METADATA_BYTES)).toString("utf8"))
}

function safeExists(p: string): boolean {
  try {
    return fs.existsSync(p)
  } catch {
    return false
  }
}

/** True only when every managed file exists and matches its manifest. */
export function isValidInstall(root: string, version: string, wanted?: ReadonlySet<string>): boolean {
  try {
    if (readCurrent(root) !== version) return false
    const dir = path.join(root, version)
    const raw = fs.readFileSync(path.join(dir, "manifest.json"), "utf8")
    const manifest = JSON.parse(raw) as Partial<InstallManifest>
    if (manifest.version !== version || !Array.isArray(manifest.files)) return false
    const names = wanted ?? new Set(manifest.files.map((f) => f.name))
    for (const name of names) {
      const entry = manifest.files.find((f) => f.name === name)
      const p = path.join(dir, "bin", name)
      if (!entry || !safeExists(p)) return false
      if (sha256File(p) !== entry.sha256) return false
    }
    return true
  } catch {
    return false
  }
}

export * as CodexInstall from "./install"
