import { createMemo, createSignal, onMount } from "solid-js"
import { reconcile } from "solid-js/store"
import { useLocal } from "../context/local"
import { useSync } from "../context/sync"
import { useProject } from "../context/project"

import { DialogSelect, type DialogSelectRef, type DialogSelectOption } from "../ui/dialog-select"
import { useTheme } from "../context/theme"
import { TextAttributes } from "@opentui/core"
import { useSDK } from "../context/sdk"
import { useToast } from "../ui/toast"

function Status(props: { enabled: boolean; loading: boolean }) {
  const { theme } = useTheme()
  if (props.loading) {
    return <span style={{ fg: theme.textMuted }}>⋯ Loading</span>
  }
  if (props.enabled) {
    return <span style={{ fg: theme.success, attributes: TextAttributes.BOLD }}>✓ Enabled</span>
  }
  return <span style={{ fg: theme.textMuted }}>○ Disabled</span>
}

export function DialogMcp() {
  const local = useLocal()
  const sync = useSync()
  const sdk = useSDK()
  const toast = useToast()
  const [, setRef] = createSignal<DialogSelectRef<unknown>>()
  const [loading, setLoading] = createSignal<string | null>(null)
  const project = useProject()

  // The boot sync can settle on a pre-merge snapshot (e.g. only the static
  // github server) when the poll loop breaks early. Refetch on open so the
  // dialog always shows live server truth; failures keep the cached store.
  onMount(() => {
    const workspace = project.workspace.current()
    void sdk.client.mcp
      .status({ workspace })
      .then((x) => {
        if (x.data) sync.set("mcp", reconcile(x.data))
      })
      .catch(() => {})
  })

  const options = createMemo(() => {
    // Track sync data and loading state to trigger re-render when they change
    const mcpData = sync.data.mcp
    const loadingMcp = loading()

    const mcpEntries = Object.entries(mcpData ?? {})
    mcpEntries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    return mcpEntries.map(([name, status]) => ({
      value: name,
      title: name,
      description: status.status === "failed" ? "failed" : status.status,
      footer: <Status enabled={local.mcp.isEnabled(name)} loading={loadingMcp === name} />,
      category: undefined,
    }))
  })

  const actions = createMemo(() => [
    {
      command: "dialog.mcp.toggle",
      title: "toggle",
      onTrigger: async (option: DialogSelectOption<string>) => {
        // Prevent toggling while an operation is already in progress
        if (loading() !== null) return

        setLoading(option.value)
        try {
          await local.mcp.toggle(option.value)
          // Refresh MCP status from server
          const status = await sdk.client.mcp.status()
          if (status.data) {
            sync.set("mcp", status.data)
          } else {
            toast.show({ message: "Failed to refresh MCP status: no data returned", variant: "error" })
          }
        } catch (error) {
          toast.show({
            message: error instanceof Error ? error.message : "Failed to toggle MCP",
            variant: "error",
          })
        } finally {
          setLoading(null)
        }
      },
    },
  ])

  return (
    <DialogSelect
      ref={setRef}
      title="MCPs"
      options={options()}
      actions={actions()}
      onSelect={(_option) => {
        // Don't close on select, only on escape
      }}
    />
  )
}
