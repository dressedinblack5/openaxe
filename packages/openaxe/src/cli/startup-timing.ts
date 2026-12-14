// ponytail: marks always recorded (array push is ~free) so boot regressions
// are visible without env vars; report() persists one summary line per boot
// to startup-timing.log (stderr is lost on TUI alt-screen swap).
import { appendFileSync, mkdirSync, openSync, statSync, writeSync } from "fs"
import { dirname, join } from "path"

const enabled = Boolean(process.env.OPENAXE_STARTUP_TIMING)
const marks: [string, number][] = []
const logFd = process.env.OPENAXE_STARTUP_TIMING_LOG ? openSync(process.env.OPENAXE_STARTUP_TIMING_LOG, "a") : null

function log(line: string) {
  if (logFd) writeSync(logFd, line + "\n")
  if (enabled) console.error(line)
}

export function mark(label: string) {
  const now = performance.now()
  if (marks.length === 0) {
    marks.push([label, now])
    if (enabled) log(`[TIMING] ${label}`)
    return
  }
  const prev = marks.at(-1)![1]
  const total = now - marks[0][1]
  marks.push([label, now])
  if (enabled) log(`[TIMING] ${label}: +${(now - prev).toFixed(0)}ms (total: ${total.toFixed(0)}ms)`)
}

export async function report() {
  if (marks.length < 2) return
  const total = marks.at(-1)![1] - marks[0][1]
  const parts = marks
    .map(([label, t], i) => (i === 0 ? label : `${label}:+${(t - marks[i - 1][1]).toFixed(0)}`))
    .join(" ")
  const line = `[TIMING] ${new Date().toISOString()} total=${total.toFixed(0)}ms ${parts}`
  log(line)
  try {
    const { Global } = await import("@opencode-ai/core/global")
    const file = join(Global.Path.log, "startup-timing.log")
    mkdirSync(dirname(file), { recursive: true })
    // ponytail: no real rotation; past 1MB restart the file (one line/boot
    // keeps it tiny for a long while anyway)
    let restart = false
    try {
      restart = statSync(file).size > 1_000_000
    } catch {}
    appendFileSync(file, line + "\n", restart ? { flag: "w" } : undefined)
  } catch {}
}
