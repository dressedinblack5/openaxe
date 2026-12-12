import path from "path"
import { Global } from "@opencode-ai/core/global"
import { Flock } from "@opencode-ai/core/util/flock"
import type { TuiKV } from "@opencode-ai/plugin/tui"

export const KEY = "plugin_enabled"

export function normalize(value: unknown): Record<string, boolean> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {}
  return Object.fromEntries(
    Object.entries(value).filter((entry): entry is [string, boolean] => typeof entry[1] === "boolean"),
  )
}

export function merge(...values: unknown[]) {
  return Object.assign({}, ...values.map(normalize))
}

export async function read(file = path.join(Global.Path.state, "kv.json")) {
  return Flock.withLock(`tui-kv:${file}`, async () => {
    const handle = Bun.file(file)
    if (!(await handle.exists())) return {}
    return normalize((await handle.json())[KEY])
  })
}

export async function set(kv: Pick<TuiKV, "get" | "set">, id: string, enabled: boolean) {
  const next = { ...normalize(kv.get(KEY, {})), [id]: enabled }
  await kv.set(KEY, next)
}

export * as PluginEnabled from "./enabled"
