import { createMemo, onMount } from "solid-js"
import { reconcile } from "solid-js/store"
import { useLocal } from "../context/local"
import { useProject } from "../context/project"
import { useSDK } from "../context/sdk"
import { useSync } from "../context/sync"
import { DialogSelect } from "../ui/dialog-select"
import { useDialog } from "../ui/dialog"

export function DialogAgent() {
  const local = useLocal()
  const dialog = useDialog()
  const sync = useSync()
  const sdk = useSDK()
  const project = useProject()

  // The boot sync fetches agents once, possibly before npm-phase plugin
  // config hooks land. Refetch on open so plugin agents appear without a
  // reload; failures keep the cached list.
  onMount(() => {
    const workspace = project.workspace.current()
    void sdk.client.app
      .agents({ workspace }, { throwOnError: true })
      .then((x) => {
        const agents = x.data ?? []
        if (agents.length > 0) sync.set("agent", reconcile(agents))
      })
      .catch(() => {})
  })

  const options = createMemo(() =>
    local.agent.list().map((item) => {
      return {
        value: item.name,
        title: item.name,
        description: item.native ? "native" : item.description,
      }
    }),
  )

  return (
    <DialogSelect
      title="Select agent"
      current={local.agent.current()?.name}
      options={options()}
      onSelect={(option) => {
        local.agent.set(option.value)
        dialog.clear()
      }}
    />
  )
}
