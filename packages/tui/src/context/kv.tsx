import { createSignal } from "solid-js"
import { createStore, unwrap } from "solid-js/store"
import { createSimpleContext } from "./helper"
import { Flock } from "@opencode-ai/core/util/flock"
import { Global } from "@opencode-ai/core/global"
import { readJson, writeJsonAtomic } from "../util/persistence"
import { useTuiPaths } from "./runtime"
import path from "node:path"

export const { use: useKV, provider: KVProvider } = createSimpleContext({
  name: "KV",
  init: () => {
    const paths = useTuiPaths()
    void Global.Path.state
    const file = path.join(paths.state, "kv.json")
    const lock = `tui-kv:${file}`
    const [ready, setReady] = createSignal(false)
    const [store, setStore] = createStore<Record<string, unknown>>()
    // Queue same-process writes so rapid updates persist in order.
    let write = Promise.resolve()

    Flock.withLock(lock, async () => readJson<Record<string, unknown>>(file))
      .then((x) => {
        setStore(x)
      })
      .catch((error) => {
        console.error("Failed to read KV state", { error })
      })
      .finally(() => {
        setReady(true)
      })

    const result = {
      get ready() {
        return ready()
      },
      get store() {
        return store
      },
      signal<T>(name: string, defaultValue: T) {
        if (store[name] === undefined) setStore(name, defaultValue)
        return [
          function () {
            return result.get(name, defaultValue)
          },
          function setter(next: T | ((prev: T) => T)) {
            result.set(name, next)
          },
        ] as const
      },
      get<Value = unknown>(key: string, fallback?: Value): Value {
        const value = store[key] ?? fallback
        // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- KV stores arbitrary JSON; the caller's Value declares the expected shape.
        return value as Value
      },
      set(key: string, value: unknown) {
        setStore(key, value)
        const snapshot = structuredClone(unwrap(store))
        write = write
          .then(async () => Flock.withLock(lock, async () => writeJsonAtomic(file, snapshot)))
          .catch((error) => {
            console.error("Failed to write KV state", { error })
          })
        void write
      },
    }
    return result
  },
})
