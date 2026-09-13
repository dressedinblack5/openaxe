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

/**
 * Stream parsed JSONL frames from a Node Readable.
 * Unparseable lines yield `null` (callers skip them) — never throws.
 */
export function jsonlFrames(readable: Readable): Stream.Stream<Record<string, unknown> | null, never> {
  const needle = "\n"
  const decoder = new TextDecoder()
  let buffer = ""

  // Build a web ReadableStream from the Node Readable's async events.
  const web = new ReadableStream<Record<string, unknown> | null | undefined>({
    start(controller) {
      readable.setEncoding("utf8")
      readable.on("data", (chunk: string) => {
        buffer += chunk
        let idx: number
        while ((idx = buffer.indexOf(needle)) >= 0) {
          const line = buffer.slice(0, idx).trim()
          buffer = buffer.slice(idx + 1)
          if (line) controller.enqueue(parseLine(line, decoder))
        }
      })
      readable.on("end", () => {
        const rest = buffer.trim()
        if (rest) controller.enqueue(parseLine(rest, decoder))
        controller.close()
      })
      readable.on("error", (err: Error) => controller.error(err))
    },
  })

  return Stream.fromReadableStream({
    evaluate: () => web,
    onError: (err) => {
      throw err
    },
  })
    .pipe(
      // Web streams allow an `undefined` element; our frames are never undefined.
      Stream.filter((frame): frame is Record<string, unknown> | null => frame !== undefined),
    )
    .pipe(
      // Convert any source error into a defect so the stream error channel is
      // `never` (the RuntimeAdapter contract requires never).
      Stream.orDie,
    )
}

function parseLine(line: string, _decoder: TextDecoder): Record<string, unknown> | null {
  // The line is already a JS string from `readable.setEncoding("utf8")`, so the
  // decoder is unused — kept for signature symmetry and future binary frames.
  try {
    return JSON.parse(line) as Record<string, unknown>
  } catch {
    return null
  }
}
