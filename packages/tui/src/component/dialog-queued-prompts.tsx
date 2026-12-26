import type { PromptRef } from "../component/prompt"
import type { SessionInputAdmitted } from "@opencode-ai/sdk/v2"
import { useDialog } from "../ui/dialog"
import { DialogSelect } from "../ui/dialog-select"
import { createMemo, createResource, createSignal } from "solid-js"
import { Locale } from "../util/locale"
import { useCommandShortcut } from "../keymap"
import { useSDK } from "../context/sdk"
import { useTheme } from "../context/theme"

function getRelativeTime(timestamp: number): string {
  const now = Date.now()
  const diff = now - timestamp
  const minutes = Math.floor(diff / 60_000)
  const hours = Math.floor(minutes / 60)
  const days = Math.floor(hours / 24)

  if (minutes < 1) return "just now"
  if (hours < 1) return `${minutes}m ago`
  if (days < 1) return `${hours}h ago`
  return `${days}d ago`
}

function getPromptPreview(input: string, maxLength: number = 50): string {
  const firstLine = input.split("\n")[0].trim()
  return Locale.truncate(firstLine, maxLength)
}

export function DialogQueuedPrompts(props: { sessionID: string; promptRef: PromptRef | undefined }) {
  const dialog = useDialog()
  const sdk = useSDK()
  const { theme } = useTheme()
  const [version, setVersion] = createSignal(0)
  const [toDelete, setToDelete] = createSignal<string>()

  const [pending] = createResource(async () => {
    version()
    const response = await sdk.client.session.pending({ sessionID: props.sessionID })
    let data: SessionInputAdmitted[] = []
    if (response && typeof response === "object" && "data" in response) {
      data = Array.isArray(response.data) ? response.data : []
    }
    return data
  })

  const deleteHint = useCommandShortcut("session.queued_prompts")

  const options = createMemo(() => {
      const items = pending() ?? []
      return items.map((item) => {
        const isDeleting = toDelete() === item.id
        const lineCount = (item.prompt.text.match(/\n/g)?.length ?? 0) + 1
        const extra = [...(item.prompt.files ?? []), ...(item.prompt.agents ?? [])]
        return {
          title: isDeleting ? `Press ${deleteHint()} again to confirm` : getPromptPreview(item.prompt.text),
          bg: isDeleting ? theme.error : undefined,
          value: item.id,
          description: getRelativeTime(item.timeCreated),
          footer: extra.length > 0 ? `~${lineCount} lines · ${extra.length} attachment${extra.length > 1 ? "s" : ""}` : `~${lineCount} lines`,
        }
      })
  })

  const withdraw = async (id: string) => {
    try {
      await sdk.client.session.withdraw({ sessionID: props.sessionID, messageID: id })
    } catch {
      // Withdrawal raced a promotion or failed; refreshing reflects reality.
    }
    setVersion((v) => v + 1)
    setToDelete(undefined)
  }

  return (
    <DialogSelect
      title="Queued prompts"
      options={options()}
      onMove={() => {
        setToDelete(undefined)
      }}
      onSelect={(option) => {
        const items = pending() ?? []
        const item = items.find((entry) => entry.id === option.value)
        if (item && props.promptRef) {
          props.promptRef.set({ input: item.prompt.text, parts: [] })
        }
        dialog.clear()
      }}
      actions={[
        {
          command: "session.queued_prompts",
          title: "delete",
          onTrigger: (option) => {
            if (toDelete() === option.value) {
              void withdraw(option.value)
              return
            }
            setToDelete(option.value)
          },
        },
      ]}
      emptyView="No pending prompts"
    />
  )
}
