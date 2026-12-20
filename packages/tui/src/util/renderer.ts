import type { CliRenderer } from "@opentui/core"

export function destroyRenderer(renderer: Pick<CliRenderer, "isDestroyed" | "setTerminalTitle" | "destroy">) {
  try {
    renderer.setTerminalTitle("")
  } catch {
    // OpenTUI 0.9: title writes throw once the native session starts closing (SIGHUP path); nothing to clear then.
  }
  if (renderer.isDestroyed) return
  renderer.destroy()
}
