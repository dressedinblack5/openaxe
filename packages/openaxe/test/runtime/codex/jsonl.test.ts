import { describe, expect, test } from "bun:test"
import { Readable } from "node:stream"
import { Effect, Stream } from "effect"
import { jsonlFrames } from "@/runtime/codex/jsonl"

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
})
