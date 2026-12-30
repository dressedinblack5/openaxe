import { createMemo, createSignal } from "solid-js"
import { useLocal } from "../context/local"
function sortBy<T>(
  items: T[],
  ...criteria: Array<
    ((item: T) => string | number | boolean) | [(item: T) => string | number | boolean, "asc" | "desc"]
  >
): T[] {
  return items.slice().sort((a, b) => {
    for (const criterion of criteria) {
      const fn = Array.isArray(criterion) ? criterion[0] : criterion
      const dir = Array.isArray(criterion) && criterion[1] === "desc" ? -1 : 1
      const va = fn(a),
        vb = fn(b)
      if (va < vb) return -1 * dir
      if (va > vb) return 1 * dir
    }
    return 0
  })
}
import { DialogSelect } from "../ui/dialog-select"
import { useDialog } from "../ui/dialog"
import { createDialogProviderOptions, DialogProvider } from "./dialog-provider"
import { DialogVariant } from "./dialog-variant"
import { go } from "fuzzysort"
import { useConnected } from "./use-connected"
import { useSync } from "../context/sync"

export function formatContext(tokens: number | undefined) {
  if (!tokens || tokens <= 0) return undefined
  if (tokens >= 1_000_000) return `${Number((tokens / 1_000_000).toFixed(1))}M`
  if (tokens >= 1_000) {
    const k = Number((tokens / 1_000).toFixed(1))
    if (k >= 1000) return `${Number((tokens / 1_000_000).toFixed(1))}M`
    return `${k}K`
  }
  return String(tokens)
}

export function DialogModel(props: {
  providerID?: string
  onModelSelect?: (providerID: string, modelID: string) => void
}) {
  const local = useLocal()
  const sync = useSync()
  const dialog = useDialog()
  const [query, setQuery] = createSignal("")

  const connected = useConnected()
  const providers = createDialogProviderOptions()

  const showExtra = createMemo(() => connected() && !props.providerID)

  const options = createMemo(() => {
    const needle = query().trim()
    const showSections = showExtra() && needle.length === 0
    const favorites = connected() ? local.model.favorite() : []
    const recents = local.model.recent()

    function toOptions(items: typeof favorites, category: string) {
      if (!showSections) return []
      return items.flatMap((item) => {
        const provider = sync.data.provider.find((provider) => provider.id === item.providerID)
        if (!provider) return []
        const model = provider.models[item.modelID]
        if (!model) return []
        return [
          {
            key: item,
            value: { providerID: provider.id, modelID: model.id },
            title: model.name ?? item.modelID,
            description: provider.name,
            category,
            disabled: provider.id === "opencode" && model.id.includes("-nano"),
            footer: formatContext(model.limit.context),
            onSelect: () => {
              onSelect(provider.id, model.id)
            },
          },
        ]
      })
    }

    const favoriteOptions = toOptions(favorites, "Favorites")
    const recentOptions = toOptions(
      recents.filter(
        (item) => !favorites.some((fav) => fav.providerID === item.providerID && fav.modelID === item.modelID),
      ),
      "Recent",
    )

    const providerOptions = sortBy(
      sync.data.provider,
      (provider) => provider.id !== "opencode",
      (provider) => provider.name,
    ).flatMap((provider) => {
      const modelEntries = Object.entries(provider.models)
      const filtered1 = modelEntries.filter(([_, info]) => info.status !== "deprecated")
      const filtered2 = filtered1.filter(([_, info]) =>
        props.providerID ? info.providerID === props.providerID : true,
      )
      const mapped = filtered2.map(([model, info]) => ({
        value: { providerID: provider.id, modelID: model },
        title: info.name ?? model,
        releaseDate: info.release_date,
        description: favorites.some((item) => item.providerID === provider.id && item.modelID === model)
          ? "(Favorite)"
          : undefined,
        category: connected() ? provider.name : undefined,
        disabled: provider.id === "opencode" && model.includes("-nano"),
        free: provider.id === "opencode" && info.cost?.input === 0,
        footer: formatContext(info.limit.context),
        onSelect() {
          onSelect(provider.id, model)
        },
      }))
      const filtered3 = mapped.filter((option) => {
        if (!showSections) return true
        if (
          favorites.some((item) => item.providerID === option.value.providerID && item.modelID === option.value.modelID)
        )
          return false
        if (
          recents.some((item) => item.providerID === option.value.providerID && item.modelID === option.value.modelID)
        )
          return false
        return true
      })
      return sortModelOptions(filtered3, props.providerID !== undefined)
    })

    const popularProviders = !connected()
      ? providers()
          .map((option) => ({
            ...option,
            category: "Popular providers",
          }))
          .slice(0, 6)
      : []

    if (needle) {
      return [
        ...sortModelOptions(
          go(needle, providerOptions, { keys: ["title", "category"] }).map((x) => x.obj),
          false,
        ),
        ...go(needle, popularProviders, { keys: ["title"] }).map((x) => x.obj),
      ]
    }

    return [...favoriteOptions, ...recentOptions, ...providerOptions, ...popularProviders]
  })

  const provider = createMemo(() =>
    props.providerID ? sync.data.provider.find((item) => item.id === props.providerID) : null,
  )

  const title = createMemo(() => {
    const value = provider()
    if (!value) return "Select model"
    return value.name
  })

  function onSelect(providerID: string, modelID: string) {
    if (props.onModelSelect) {
      props.onModelSelect(providerID, modelID)
      return
    }
    local.model.set({ providerID, modelID }, { recent: true })
    const list = local.model.variant.list()
    const cur = local.model.variant.selected()
    if (cur === "default" || (cur && list.includes(cur))) {
      dialog.clear()
      return
    }
    if (list.length > 0) {
      dialog.replace(() => <DialogVariant />)
      return
    }
    dialog.clear()
  }

  return (
    <DialogSelect<ReturnType<typeof options>[number]["value"]>
      options={options()}
      actions={[
        {
          command: "model.dialog.provider",
          title: connected() ? "Connect provider" : "View all providers",
          onTrigger() {
            dialog.replace(() => <DialogProvider />)
          },
        },
        {
          command: "model.dialog.favorite",
          title: "Favorite",
          hidden: !connected(),
          onTrigger: (option) => {
            const value = option.value
            if (typeof value === "string") return
            local.model.toggleFavorite(value)
          },
        },
      ]}
      onFilter={setQuery}
      flat={true}
      skipFilter={true}
      title={title()}
      current={local.model.current()}
    />
  )
}

export function sortModelOptions<
  T extends { footer?: string; free?: boolean; releaseDate: string | number; title: string },
>(options: T[], newestFirst: boolean) {
  if (newestFirst) return sortBy(options, [(option) => option.releaseDate, "desc"], (option) => option.title)
  return sortBy(
    options,
    (option) => !option.free,
    [(option) => option.releaseDate, "desc"],
    (option) => option.title,
  )
}
