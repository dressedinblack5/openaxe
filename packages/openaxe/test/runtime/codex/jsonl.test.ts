import { describe, expect, test } from "bun:test"
import { Readable } from "node:stream"
import { Effect, Stream } from "effect"
import { jsonlFrames } from "@/runtime/codex/jsonl"
import { translateCodexFrame } from "@/runtime/codex/translate"

const collect = <A>(stream: Stream.Stream<A, never>) => Effect.runPromise(Stream.runCollect(stream))

describe("jsonlFrames", () => {
  test("parses newline-delimited JSON objects", async () => {
    const readable = Readable.from(['{"type":"a"}\n', '{"type":"b"}\n'])
    const frames = await collect(jsonlFrames(readable))
    expect(frames).toEqual([{ type: "a" }, { type: "b" }])
  })

  test("handles a frame split across chunks", async () => {
    const readable = Readable.from(["{\"type\":\"a\",\"payload\":", '{"x":1}}\n'])
    const frames = await collect(jsonlFrames(readable))
    expect(frames).toEqual([{ type: "a", payload: { x: 1 } }])
  })

  test("yields null for unparseable lines without throwing", async () => {
    const readable = Readable.from(["not-json\n", '{"type":"ok"}\n'])
    const frames = await collect(jsonlFrames(readable))
    expect(frames).toEqual([null, { type: "ok" }])
  })

  test("handles trailing line without newline on end", async () => {
    const readable = Readable.from(['{"type":"last"}'])
    const frames = await collect(jsonlFrames(readable))
    expect(frames).toEqual([{ type: "last" }])
  })

  test("empty input yields no frames", async () => {
    const readable = Readable.from([])
    const frames = await collect(jsonlFrames(readable))
    expect(frames).toEqual([])
  })

  test("readable error surfaces as an error frame and completes without defect", async () => {
    const readable = new Readable({ read() {} })
    const done = collect(jsonlFrames(readable))
    readable.push('{"type":"a"}\n')
    readable.destroy(new Error("boom"))
    const frames = await done
    expect(frames).toEqual([{ type: "a" }, { type: "error", message: "boom", payload: { message: "boom" } }])
    // The error frame translates to providerError (never an Effect defect).
    const errFrame = frames.find((f) => f?.type === "error")!
    const events = translateCodexFrame(errFrame)!
    expect(events[0].type).toBe("provider-error")
    if (events[0].type === "provider-error") expect(events[0].message).toBe("boom")
    // Listeners are detached after the terminal error.
    expect(readable.listenerCount("data")).toBe(0)
    expect(readable.listenerCount("end")).toBe(0)
    expect(readable.listenerCount("error")).toBe(0)
  })

  test("malformed lines warn at most 5 times per stream", async () => {
    const warns: unknown[][] = []
    const orig = console.warn
    console.warn = (...args: unknown[]) => {
      warns.push(args)
    }
    try {
      const readable = Readable.from([Array.from({ length: 10 }, (_, i) => `bad-${i}\n`).join("")])
      const frames = await collect(jsonlFrames(readable))
      expect(frames).toEqual(Array(10).fill(null))
    } finally {
      console.warn = orig
    }
    expect(warns.length).toBe(5)
  })

  test("early cancel removes listeners", async () => {
    const readable = new Readable({ read() {} })
    readable.push('{"type":"a"}\n')
    const frames = await Effect.runPromise(Stream.runCollect(jsonlFrames(readable).pipe(Stream.take(1))))
    expect(frames.length).toBe(1)
    expect(readable.listenerCount("data")).toBe(0)
    expect(readable.listenerCount("end")).toBe(0)
    expect(readable.listenerCount("error")).toBe(0)
    readable.destroy()
  })
})
