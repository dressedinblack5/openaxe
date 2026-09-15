import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Effect } from "effect"
import type { ResolvedInstall } from "../types"

// ponytail: Windows-safe binary resolution without hardcoding a username.
// Tries PATH first ("codex"), then the per-user sandbox-bin installed by the
// Codex installer on Windows. Env override CODEX_BIN wins for CI/custom installs.

export type CodexInstallSource = "env" | "managed" | "sandbox" | "path"

export interface CodexCandidate {
  readonly executable: string
  readonly source: CodexInstallSource
}

/** Managed codex root: <data>/runtimes/codex (Global.Path.data convention). */
export function codexManagedRoot(home = os.homedir()): string {
  const app = "openaxe"
  if (process.platform === "win32") {
    const base = process.env.APPDATA ?? path.join(home, "AppData", "Roaming")
    return path.join(base, app, "runtimes", "codex")
  }
  return path.join(home, ".local", "share", app, "runtimes", "codex")
}

/** Read the active managed version pointer (null when absent/invalid). */
export function readCurrent(root: string): string | null {
  try {
    const raw = fs.readFileSync(path.join(root, "current.json"), "utf8")
    const parsed = JSON.parse(raw) as { version?: unknown }
    if (typeof parsed.version !== "string" || !/^\d+\.\d+\.\d+$/.test(parsed.version)) return null
    return parsed.version
  } catch {
    return null
  }
}

/**
 * Managed candidate for resolution priority (null when not activated or
 * incomplete on disk — an incomplete managed install must never win).
 */
export function managedCandidate(root = codexManagedRoot()): CodexCandidate | null {
  const version = readCurrent(root)
  if (!version) return null
  const exe = process.platform === "win32" ? "codex.exe" : "codex"
  const executable = path.join(root, version, "bin", exe)
  try {
    if (!fs.existsSync(executable)) return null
    const dir = path.dirname(executable)
    const missing = requiredCompanions().some((n) => {
      try {
        return !fs.existsSync(path.join(dir, n))
      } catch {
        return true
      }
    })
    if (missing) return null
  } catch {
    return null
  }
  return { executable, source: "managed" }
}

/** Ordered candidates to try when spawning the Codex CLI. */
export function codexBinaryCandidates(): string[] {
  return codexCandidates().map((c) => c.executable)
}

/** Ordered candidates with their source attached. */
export function codexCandidates(): CodexCandidate[] {
  const out: CodexCandidate[] = []
  const envBin = process.env.CODEX_BIN?.trim()
  if (envBin) out.push({ executable: envBin, source: "env" })
  // ponytail: managed wins over system/sandbox fallbacks, but only when
  // complete — managedCandidate returns null for broken managed content.
  // Canonical PATH installs beat the sandbox compatibility fallback.
  try {
    const managed = managedCandidate()
    if (managed) out.push(managed)
  } catch {
    // resolution never throws — fall through to legacy candidates
  }
  out.push({ executable: "codex", source: "path" })
  if (process.platform === "win32") {
    try {
      const home = os.homedir()
      if (home) out.push({ executable: path.join(home, ".codex", ".sandbox-bin", "codex.exe"), source: "sandbox" })
    } catch {
      // homedir can throw in restricted envs — ignore, PATH candidate already queued
    }
  }
  return out
}

/**
 * Required Windows companion executables for modern Codex tool execution,
 * resolved as siblings of the Codex binary. Official packaging ships all of
 * them beside codex.exe; a missing one breaks real tool calls while chat
 * keeps working. Static presence check only — helpers do not uniformly
 * expose version metadata, so no version parsing is attempted.
 */
export function requiredCompanions(): ReadonlyArray<string> {
  const exe = process.platform === "win32" ? ".exe" : ""
  const base = ["codex-code-mode-host", "codex-windows-sandbox-setup", "codex-command-runner"]
  // ponytail: command-runner/setup are Windows-only sandbox helpers;
  // other platforms only need the code-mode host beside the binary.
  const names = process.platform === "win32" ? base : base.slice(0, 1)
  return names.map((n) => `${n}${exe}`)
}

/** Parse the first semver token — covers "codex-cli 0.153.0". */
export function parseCodexVersion(raw: string): string | null {
  const first = raw.trim().split("\n")[0]?.trim() ?? ""
  if (!first) return null
  return /(\d+\.\d+\.\d+)/.exec(first)?.[1] ?? first
}

export interface ResolveDeps {
  readonly candidates: ReadonlyArray<CodexCandidate>
  /** File-existence check (node:fs in prod, fake in tests). */
  readonly existsSync: (p: string) => boolean
  /** Bounded `--version` probe returning the parsed version or null. */
  readonly probeVersion: (executable: string) => Promise<string | null>
}

/**
 * Resolve ONE coherent Codex installation.
 * - Probes every candidate's version (never trusts existence alone).
 * - Validates required companions beside the binary, resolving bare PATH
 *   names via PATH lookup first; an unresolvable PATH binary is unverified
 *   and never claims complete:true.
 * - Prefers the first COMPLETE install; falls back to the first versionable
 *   (incomplete) one with a safe reason; null when nothing answers.
 */
export async function resolveCodexInstall(deps: ResolveDeps): Promise<ResolvedInstall | null> {
  let fallback: ResolvedInstall | null = null
  for (const candidate of deps.candidates) {
    const version = await deps.probeVersion(candidate.executable).catch(() => null)
    if (!version) continue
    const { verified, missing } = companionStatus(candidate.executable, deps.existsSync)
    if (verified && missing.length === 0) {
      return { executable: candidate.executable, version, complete: true, reason: null, source: candidate.source }
    }
    fallback ??= {
      executable: candidate.executable,
      version,
      complete: false,
      reason: verified ? `Missing ${missing[0]}` : `Unverified companions for "${candidate.executable}"`,
      source: candidate.source,
    }
  }
  return fallback
}

/** Resolve a bare binary name against PATH (null when not found). */
function resolveOnPath(name: string, existsSync: (p: string) => boolean): string | null {
  const pathEnv = process.env.PATH ?? ""
  if (!pathEnv) return null
  const names =
    process.platform === "win32" && !path.extname(name) ? [name, `${name}.exe`, `${name}.cmd`, `${name}.bat`] : [name]
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue
    for (const n of names) {
      const full = path.join(dir, n)
      try {
        if (existsSync(full)) return full
      } catch {
        continue
      }
    }
  }
  return null
}

function companionStatus(executable: string, existsSync: (p: string) => boolean): { verified: boolean; missing: string[] } {
  let dir: string | null = null
  if (path.isAbsolute(executable)) {
    dir = path.dirname(executable)
  } else {
    const resolved = resolveOnPath(executable, existsSync)
    if (!resolved) return { verified: false, missing: [] }
    dir = path.dirname(resolved)
  }
  const missing = requiredCompanions().filter((name) => {
    try {
      return !existsSync(path.join(dir, name))
    } catch {
      return true
    }
  })
  return { verified: true, missing }
}

// ponytail: real filesystem + bounded spawn probe; never throws.
const realDeps = (candidates: ReadonlyArray<CodexCandidate>): ResolveDeps => ({
  candidates,
  existsSync: (p) => fs.existsSync(p),
  probeVersion: async (executable) => {
    try {
      const { run } = await import("@/util/process")
      const res = await run([executable, "--version"], { nothrow: true, timeout: 2_000 })
      if (res.code !== 0) return null
      return parseCodexVersion(res.stdout.toString())
    } catch (cause) {
      Effect.runFork(
        Effect.logWarning("codex version probe failed", {
          executable,
          cause: cause instanceof Error ? cause.message : String(cause),
        }),
      )
      return null
    }
  },
})

/** Resolve using the live machine (candidates + fs + spawn). */
export function resolveCodex(): Promise<ResolvedInstall | null> {
  return resolveCodexInstall(realDeps(codexCandidates()))
}

/** True when the error looks like "binary not found". */
export function isBinaryNotFoundError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err)
  return /ENOENT/i.test(msg) || /not found/i.test(msg) || /spawn.*codex/i.test(msg)
}
