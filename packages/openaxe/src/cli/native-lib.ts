import { mkdir, copyFile, access } from "node:fs/promises"
import { join, dirname } from "node:path"
import { platform, tmpdir } from "node:os"
import { fileURLToPath } from "node:url"

const LIB_NAME = platform() === "win32" ? "opentui.dll" : `libopentui.${platform() === "darwin" ? "dylib" : "so"}`

async function exists(p: string): Promise<boolean> {
  try {
    await access(p)
    return true
  } catch {
    return false
  }
}

async function stageLib(libPath: string): Promise<string> {
  if (platform() !== "win32" || !libPath.startsWith("\\\\")) return libPath
  const stagedDir = join(tmpdir(), "openaxe-native-lib")
  await mkdir(stagedDir, { recursive: true })
  const staged = join(stagedDir, LIB_NAME)
  try {
    await copyFile(libPath, staged)
    return staged
  } catch {
    return libPath
  }
}

export async function ensureNativeLib(): Promise<string | null> {
  const execPath = process.execPath
  if (execPath && execPath !== "") {
    const libPath = join(dirname(execPath), LIB_NAME)
    if (await exists(libPath)) return stageLib(libPath)
  }
  const pkgBinPath = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "bin", LIB_NAME)
  if (await exists(pkgBinPath)) return stageLib(pkgBinPath)
  return null
}
