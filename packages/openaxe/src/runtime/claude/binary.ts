import os from "node:os"
import path from "node:path"

// ponytail: Windows-safe binary resolution without hardcoding a username.
export function claudeBinaryCandidates(): string[] {
  const out: string[] = []
  const envBin = process.env.CLAUDE_BIN?.trim()
  if (envBin) out.push(envBin)
  if (process.platform === "win32") {
    try {
      const home = os.homedir()
      if (home) {
        out.push(path.join(home, "AppData", "Roaming", "npm", "claude.cmd"))
        out.push(path.join(home, ".claude", "bin", "claude.cmd"))
      }
    } catch {
      // homedir can throw — ignore
    }
  }
  out.push("claude")
  return out
}

export function isClaudeBinaryNotFoundError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err)
  return /ENOENT/i.test(msg) || /not found/i.test(msg) || /spawn.*claude/i.test(msg)
}
