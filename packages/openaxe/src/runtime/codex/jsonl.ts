/**
 * Incremental JSONL framing.
 *
 * The Codex CLI (`codex exec --json`) streams one JSON object per line to
 * stdout. This module takes a Node `Readable` and produces a `Stream` of
 * parsed objects, splitting on newlines without buffering the whole output.
 *
 * A line that fails to parse is skipped (the CLI emits informational frames
 * that are not part of the response), but parse errors are never thrown —
 * they surface as `null` values the translator can ignore.
 */
import type { Readable } from "node:stream"
import { Stream } from "effect"

// Malformed-line warnings are throttled per stream so a chatty CLI cannot
// flood the logs; the count resets for every jsonlFrames() call.
const MAX_MALFORMED_WARNINGS = 5

/**
 * Stream parsed JSONL frames from a Node Readable.
 * Unparseable lines yield `null` (callers skip them) — never throws.
 * A readable error is emitted as an `{type:"error"}` data frame (which the
 * translators turn into `LLMEvent.providerError`) and then the stream closes
 * normally, so the error channel stays `never` and no Effect defect escapes.
 */
export function jsonlFrames(readable: Readable): Stream.Stream<Record<string, unknown> | null, never> {
  const needle = "\n"
  let buffer = ""
  let malformed = 0
  let settled = false
  let cleanup = () => {}

  // Build a web ReadableStream from the Node Readable's async events.
  const web = new ReadableStream<Record<string, unknown> | null | undefined>({
    start(controller) {
      const parseLine = (line: string): Record<string, unknown> | null => {
        try {
          return JSON.parse(line) as Record<string, unknown>
        } catch {
          malformed += 1
          if (malformed <= MAX_MALFORMED_WARNINGS) {
            console.warn(`[jsonl] skipping malformed line (${malformed}/${MAX_MALFORMED_WARNINGS} shown): ${line.slice(0, 120)}`)
          }
          return null
        }
      }
      const onData = (chunk: string) => {
        if (settled) return
        buffer += chunk
        let idx: number
        while ((idx = buffer.indexOf(needle)) >= 0) {
          const line = buffer.slice(0, idx).trim()
          buffer = buffer.slice(idx + 1)
          if (line) {
            try {
              controller.enqueue(parseLine(line))
            } catch {
              // Consumer cancelled mid-chunk; further enqueues would throw.
              return
            }
          }
        }
      }
      const onEnd = () => {
        if (settled) return
        settled = true
        const rest = buffer.trim()
        buffer = ""
        if (rest) {
          try {
            controller.enqueue(parseLine(rest))
          } catch {
            // Consumer already gone; drop the tail.
          }
        }
        cleanup()
        try {
          controller.close()
        } catch {
          // Already cancelled; close is a no-op then.
        }
      }
      const onError = (err: Error) => {
        if (settled) return
        settled = true
        const message = typeof err?.message === "string" && err.message ? err.message : String(err)
        cleanup()
        try {
          controller.enqueue({ type: "error", message, payload: { message } })
        } catch {
          // Consumer already gone; the error has nowhere to go.
        }
        try {
          controller.close()
        } catch {
          // Already cancelled; close is a no-op then.
        }
      }
      cleanup = () => {
        readable.off("data", onData)
        readable.off("end", onEnd)
        readable.off("error", onError)
      }
      readable.setEncoding("utf8")
      readable.on("data", onData)
      readable.on("end", onEnd)
      readable.on("error", onError)
    },
    cancel() {
      settled = true
      cleanup()
    },
  })

  return Stream.fromReadableStream({
    evaluate: () => web,
    onError: (err) => {
      // Unreachable: controller.error is never called, so reader.read()
      // never rejects. Kept because the Effect API requires the handler.
      throw err
    },
  }).pipe(
    // Web streams allow an `undefined` element; our frames are never undefined.
    Stream.filter((frame): frame is Record<string, unknown> | null => frame !== undefined),
  )
}
