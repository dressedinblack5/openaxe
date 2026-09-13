import { Show, For, createSignal, createMemo } from "solid-js"
import { TextAttributes } from "@opentui/core"
import { useRenderer } from "@opentui/solid"
import { useSDK } from "../context/sdk"
import { useRoute } from "../context/route"
import { useBindings } from "../keymap"
import { useToast } from "../ui/toast"
import { useTheme, selectedForeground } from "../context/theme"

interface RuntimeManagement {
  installation: "missing" | "installed"
  managed: boolean
  managedVersion: string | null
  update: "unknown"
}

interface RuntimeStatus {
  id: string
  label: string
  installed: boolean
  version: string | null
  authenticated: boolean | "unknown"
  health: "ok" | "not_installed" | "not_authenticated" | "incomplete" | "unknown"
  healthDetail: string | null
  management: RuntimeManagement
  models: string[]
  loginSupported: boolean
  installHint: string | null
}

interface AuthResult {
  ok: boolean
  message: string
}

function isRuntimeManagement(value: unknown): value is RuntimeManagement {
  return (
    typeof value === "object" &&
    value !== null &&
    "installation" in value &&
    (value.installation === "missing" || value.installation === "installed") &&
    "managed" in value &&
    typeof value.managed === "boolean" &&
    "managedVersion" in value &&
    (typeof value.managedVersion === "string" || value.managedVersion === null) &&
    "update" in value &&
    value.update === "unknown"
  )
}

function isRuntimeStatus(value: unknown): value is RuntimeStatus {
  return (
    typeof value === "object" &&
    value !== null &&
    "id" in value &&
    typeof value.id === "string" &&
    "label" in value &&
    typeof value.label === "string" &&
    "installed" in value &&
    typeof value.installed === "boolean" &&
    "version" in value &&
    (typeof value.version === "string" || value.version === null) &&
    "authenticated" in value &&
    (typeof value.authenticated === "boolean" || value.authenticated === "unknown") &&
    "health" in value &&
    (value.health === "ok" || value.health === "not_installed" || value.health === "not_authenticated" || value.health === "incomplete" || value.health === "unknown") &&
    "healthDetail" in value &&
    (typeof value.healthDetail === "string" || value.healthDetail === null) &&
    "management" in value &&
    isRuntimeManagement(value.management) &&
    "models" in value &&
    Array.isArray(value.models) &&
    value.models.every((model) => typeof model === "string") &&
    "loginSupported" in value &&
    typeof value.loginSupported === "boolean" &&
    "installHint" in value &&
    (typeof value.installHint === "string" || value.installHint === null)
  )
}

function isAuthResult(value: unknown): value is AuthResult {
  return typeof value === "object" && value !== null && "ok" in value && typeof value.ok === "boolean" && "message" in value && typeof value.message === "string"
}

interface InstallResult {
  ok: boolean
  runtimeId: string
  version: string
}

function isInstallResult(value: unknown): value is InstallResult {
  return (
    typeof value === "object" &&
    value !== null &&
    "ok" in value &&
    typeof value.ok === "boolean" &&
    "runtimeId" in value &&
    typeof value.runtimeId === "string" &&
    "version" in value &&
    typeof value.version === "string"
  )
}

function errorMessage(error: unknown, fallback: string): string {
  if (typeof error === "object" && error !== null && "message" in error && typeof error.message === "string" && error.message) return error.message
  return fallback
}

// ponytail: backend enum never shown raw — one human label per state
function humanize(health: RuntimeStatus["health"]): string {
  if (health === "ok") return "Healthy"
  if (health === "not_authenticated") return "Login required"
  if (health === "not_installed") return "Not installed"
  if (health === "incomplete") return "Incomplete runtime"
  return "Unknown"
}

async function fetchJson<T>(url: string, fetchFn: typeof fetch, validate: (value: unknown) => value is T, init?: RequestInit): Promise<T> {
  const res = await fetchFn(url, init)
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const value: unknown = await res.json()
  if (!validate(value)) throw new Error(`Invalid response from ${url}`)
  return value
}

export function ExtensionsScreen() {
  const sdk = useSDK()
  const toast = useToast()
  const { theme } = useTheme()
  const route = useRoute()
  const renderer = useRenderer()
  const focusedFg = selectedForeground(theme)

  const goBack = () => {
    const data = route.data
    route.navigate(data.type === "extensions" && data.returnTo ? data.returnTo : { type: "home" })
  }

  type ActionKind = "refresh" | "login" | "logout" | "install"
  interface ScreenAction {
    key: string
    kind: ActionKind
    id: string
    label: string
  }

  const [runtimes, setRuntimes] = createSignal<RuntimeStatus[] | null>(null)
  const [loading, setLoading] = createSignal(true)
  const [error, setError] = createSignal<string | null>(null)
  const [pending, setPending] = createSignal<string | null>(null)
  const [focusedAction, setFocusedAction] = createSignal<number | undefined>(undefined)

  // Flat keyboard-navigable action list, rebuilt from runtimes (DialogSelect pattern)
  const screenActions = createMemo<ScreenAction[]>(() => {
    const list: ScreenAction[] = []
    for (const rt of runtimes() ?? []) {
      // ponytail: Install only when nothing is installed — managed runtimes
      // never show npm/PATH/sandbox internals, just one action.
      if (!rt.installed) list.push({ key: `install:${rt.id}`, kind: "install", id: rt.id, label: "Install" })
      if (rt.loginSupported && rt.authenticated !== true)
        list.push({ key: `login:${rt.id}`, kind: "login", id: rt.id, label: "Log in" })
      if (rt.loginSupported && rt.authenticated === true)
        list.push({ key: `logout:${rt.id}`, kind: "logout", id: rt.id, label: "Log out" })
      list.push({ key: `refresh:${rt.id}`, kind: "refresh", id: rt.id, label: "Refresh" })
    }
    return list
  })

  const moveAction = (direction: 1 | -1) => {
    const total = screenActions().length
    if (total === 0) return
    setFocusedAction((index) => {
      if (index === undefined) return direction === 1 ? 0 : total - 1
      const next = index + direction
      return next < 0 || next >= total ? undefined : next
    })
  }

  const triggerFocused = () => {
    const action = screenActions()[focusedAction() ?? -1]
    if (!action || pending()) return
    void runAction(action.id, action.kind, action.label)
  }

  useBindings(() => ({
    bindings: [
      { key: "escape", desc: "Back", group: "Extensions", cmd: goBack },
      { key: "tab", desc: "Next action", group: "Extensions", cmd: () => moveAction(1) },
      { key: "shift+tab", desc: "Previous action", group: "Extensions", cmd: () => moveAction(-1) },
      { key: "enter", desc: "Run focused action", group: "Extensions", cmd: triggerFocused },
    ],
  }))

  const baseUrl = () => sdk.url.replace(/\/+$/, "")
  const directoryQuery = () => `?directory=${encodeURIComponent(sdk.directory ?? "")}`

  const loadRuntimes = async () => {
    setLoading(true)
    setError(null)
    try {
      const list = await fetchJson(
        `${baseUrl()}/runtime${directoryQuery()}`,
        sdk.fetch,
        (value): value is RuntimeStatus[] => Array.isArray(value) && value.every(isRuntimeStatus),
      )
      setRuntimes(list)
    } catch (e: unknown) {
      setRuntimes(null)
      setError(errorMessage(e, "Unknown error fetching runtimes"))
    } finally {
      setLoading(false)
    }
  }

  // load on mount — plain promise, no effect/render throw
  void loadRuntimes()

  const runAction = async (id: string, action: "refresh" | "login" | "logout" | "install", busyLabel: string) => {
    if (pending()) return
    setPending(`${action}:${id}`)
    try {
      if (action === "refresh") {
        await fetchJson(`${baseUrl()}/runtime/${id}/refresh${directoryQuery()}`, sdk.fetch, isRuntimeStatus, {
          method: "POST",
        })
        await loadRuntimes()
        toast.show({ message: `Refreshed ${id}`, variant: "success" })
        return
      }
      if (action === "install") {
        const result = await fetchJson(`${baseUrl()}/runtime/${id}/install${directoryQuery()}`, sdk.fetch, isInstallResult, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        })
        await loadRuntimes()
        toast.show({ message: result.ok ? `Installed ${id} ${result.version}` : `Install ${id} failed`, variant: result.ok ? "success" : "error" })
        return
      }
      const result = await fetchJson(`${baseUrl()}/runtime/${id}/${action}${directoryQuery()}`, sdk.fetch, isAuthResult, {
        method: "POST",
      })
      await loadRuntimes()
      toast.show({ message: result.message, variant: result.ok ? "success" : "error" })
    } catch (e: unknown) {
      toast.show({ message: `${busyLabel} ${id} failed: ${errorMessage(e, "unknown")}`, variant: "error" })
    } finally {
      setPending(null)
      // ponytail: claude probes retitle the shared console — re-assert ours when done
      renderer.setTerminalTitle("OpenAxe")
    }
  }

  const isPending = (action: string, id: string) => pending() === `${action}:${id}`

  return (
    <box flexGrow={1} minHeight={0} flexDirection="column" alignItems="center">
      <box flexGrow={1} minHeight={0} flexDirection="column" maxWidth={76} width="100%" paddingLeft={2} paddingRight={2}>
        <box height={1} minHeight={0} />
        <text fg={theme.text} attributes={TextAttributes.BOLD}>
          Extensions (runtime status)
        </text>
        <box height={1} minHeight={0} />

        {loading() ? (
          <text fg={theme.textMuted}>Loading runtime status...</text>
        ) : error() ? (
          <text fg={theme.error}>{error()}</text>
        ) : (
          <box flexGrow={1} minHeight={0} flexDirection="column">
            <For each={runtimes()}>
              {(rt) => (
                <box marginTop={1} padding={1} backgroundColor={theme.backgroundElement} flexDirection="column" gap={0}>
                  <box flexDirection="row" gap={1}>
                    <text fg={theme.text} attributes={TextAttributes.BOLD}>{rt.label}</text>
                    <text fg={rt.installed ? theme.success : theme.textMuted}>
                      {rt.installed ? `v${rt.version ?? "?"}` : "not installed"}
                    </text>
                    <text fg={rt.health === "ok" ? theme.success : theme.warning}>{humanize(rt.health)}</text>
                  </box>
                  <box flexDirection="row" gap={2}>
                    <text fg={theme.text}>Installed: {rt.installed ? "Yes" : "No"}</text>
                    <text fg={theme.text}>
                      Authentication: {rt.authenticated === true ? "Logged in" : rt.authenticated === false ? "Login required" : "Unknown"}
                    </text>
                  </box>
                  <Show when={rt.models.length > 0}>
                    <text fg={theme.textMuted}>Models: {rt.models.join(", ")}</text>
                  </Show>
                  <Show when={!rt.installed && rt.installHint}>
                    <text fg={theme.warning}>{rt.installHint}</text>
                  </Show>
                  <Show when={rt.health === "incomplete" && rt.healthDetail}>
                    <text fg={theme.warning}>{rt.healthDetail}</text>
                  </Show>
                  <Show when={isPending("login", rt.id)}>
                    <text fg={theme.primary}>Logging in... Complete login in your browser</text>
                  </Show>
                  <Show when={isPending("install", rt.id)}>
                    <text fg={theme.primary}>Installing... This downloads the official runtime</text>
                  </Show>
                  <box flexDirection="row" gap={2} marginTop={0.5}>
                    <For
                      each={
                        (
                          (!rt.installed
                            ? [{ kind: "install", label: "Install" }]
                            : rt.loginSupported && rt.authenticated !== true
                              ? [{ kind: "login", label: "Log in" }]
                              : rt.loginSupported && rt.authenticated === true
                                ? [{ kind: "logout", label: "Log out" }]
                                : []) as { kind: ActionKind; label: string }[]
                        ).concat([{ kind: "refresh", label: "Refresh" }])
                      }
                    >
                      {(item) => {
                        const flatIndex = () => screenActions().findIndex((a) => a.key === `${item.kind}:${rt.id}`)
                        const focused = () => focusedAction() === flatIndex()
                        const busy = () => isPending(item.kind, rt.id)
                        return (
                          <box
                            backgroundColor={focused() ? theme.primary : undefined}
                            onMouseDown={() => runAction(rt.id, item.kind, item.label)}
                          >
                            <text
                              fg={busy() ? theme.textMuted : focused() ? focusedFg : theme.primary}
                              attributes={focused() ? TextAttributes.BOLD : undefined}
                            >
                              {focused() ? `[ ${busy() ? "..." : item.label} ]` : busy() ? `${item.label}...` : item.label}
                            </text>
                          </box>
                        )
                      }}
                    </For>
                  </box>
                </box>
              )}
            </For>
            <Show when={!runtimes()?.length}>
              <text fg={theme.textMuted}>No runtimes available.</text>
            </Show>
          </box>
        )}

        <box height={1} minHeight={0} />
        <box backgroundColor={theme.background}>
          <text fg={theme.textMuted}>Esc Back • Tab actions • Enter run • status only, no model selection</text>
        </box>
      </box>
    </box>
  )
}
