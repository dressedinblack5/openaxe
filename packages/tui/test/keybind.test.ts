import { expect, test } from "bun:test"
import { TuiKeybind } from "../src/config/keybind"

function defaultKeys(value: unknown): string[] {
  if (value === false || value === "none") return []
  const items = Array.isArray(value) ? value : [value]
  return items.flatMap((item) => {
    if (typeof item === "string") return item.split(",").map((key) => key.trim()).filter(Boolean)
    if (typeof item === "object" && item !== null && "key" in item && typeof item.key === "string") return [item.key]
    return []
  })
}

// Every duplicate below is deliberate and context-separated: dialog, autocomplete,
// and managed-textarea bindings are only active in their own layer/context, and
// the session-route vs home-screen handlers are never mounted together.
// A new duplicate default key must be reviewed and added here explicitly.
const allowed = {
  "<leader>h": ["messages_toggle_conceal", "tips_toggle"],
  "ctrl+a": ["input_line_home", "model_provider_list"],
  "ctrl+b": ["input_move_left", "session_background"],
  "ctrl+c": ["app_exit", "input_clear"],
  "ctrl+d": ["dialog.move_session.delete", "input_delete", "session_delete", "stash_delete"],
  "ctrl+f": ["input_move_right", "permission.prompt.fullscreen", "session_pin_toggle"],
  "ctrl+n": ["dialog.select.next", "prompt.autocomplete.next"],
  "ctrl+p": ["command_list", "dialog.select.prev", "prompt.autocomplete.prev"],
  "ctrl+r": ["dialog.move_session.refresh", "session_rename"],
  down: ["dialog.select.next", "history_next", "input_move_down", "prompt.autocomplete.next"],
  end: ["dialog.select.end", "input_buffer_end", "messages_last"],
  escape: ["diff_close", "prompt.autocomplete.hide", "session_interrupt"],
  home: ["dialog.select.home", "input_buffer_home", "messages_first"],
  left: ["diff_collapse", "input_move_left", "session_child_cycle_reverse"],
  pagedown: ["dialog.select.page_down", "messages_page_down"],
  pageup: ["dialog.select.page_up", "messages_page_up"],
  return: ["dialog.prompt.submit", "dialog.select.submit", "input_submit", "prompt.autocomplete.select"],
  right: ["diff_expand", "input_move_right", "session_child_cycle"],
  space: ["dialog.mcp.toggle", "diff_toggle", "plugins.toggle"],
  tab: ["agent_cycle", "prompt.autocomplete.complete"],
  up: ["dialog.select.prev", "history_previous", "input_move_up", "prompt.autocomplete.prev", "session_parent"],
}

test("default keybind keys are only duplicated where context-separated", () => {
  const byKey = new Map<string, string[]>()
  for (const [name, item] of Object.entries(TuiKeybind.Definitions)) {
    for (const key of defaultKeys(item.default)) {
      byKey.set(key, [...(byKey.get(key) ?? []), name])
    }
  }
  const duplicates = Object.fromEntries(
    Array.from(byKey.entries())
      .filter(([, names]) => names.length > 1)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, names]) => [key, [...names].sort()]),
  )
  expect(duplicates).toEqual(allowed)
})

test("session_queued_prompts is unbound by default (no handler, <leader>q belongs to app_exit)", () => {
  expect(TuiKeybind.parse({}).session_queued_prompts).toBe("none")
})
