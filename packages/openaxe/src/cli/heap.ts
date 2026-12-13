import path from "path"
import { writeHeapSnapshot } from "node:v8"

const MINUTE = 60_000
const LIMIT = 1 * 1024 * 1024 * 1024

let timer: Timer | undefined
let lock = false
let armed = true

export async function start() {
  if (timer) return
  const heapSnapshotsEnabled =
    process.env["OPENCODE_AUTO_HEAP_SNAPSHOT"]?.toLowerCase() === "true" ||
    process.env["OPENCODE_AUTO_HEAP_SNAPSHOT"] === "1"

  const { Global } = await import("@opencode-ai/core/global")

  const run = async () => {
    if (lock) return

    const stat = process.memoryUsage()
    if (stat.rss <= LIMIT) {
      armed = true
      return
    }
    if (!armed) return
    armed = false

    console.error(`[openaxe] heap ${(stat.rss / 1e9).toFixed(2)}GB exceeds 1GB (pid ${process.pid})`)
    if (!heapSnapshotsEnabled) return

    lock = true
    const file = path.join(
      Global.Path.log,
      `heap-${process.pid}-${new Date().toISOString().replace(/[:.]/g, "")}.heapsnapshot`,
    )
    await Promise.resolve()
      .then(() => writeHeapSnapshot(file))
      .catch(() => {})

    lock = false
  }

  timer = setInterval(() => {
    void run()
  }, MINUTE)
  timer.unref?.()
}

export * as Heap from "./heap"
