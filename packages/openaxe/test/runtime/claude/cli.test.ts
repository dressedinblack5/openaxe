import { describe, expect, test } from "bun:test"
import { Readable } from "node:stream"
import { Effect, Stream } from "effect"
import { claudeExec } from "@/runtime/claude/cli"
import { _resetClaudeTranslateState } from "@/runtime/claude/translate"
import { LLMEvent } from "@opencode-ai/llm"
import type { Child } from "@/util/process"

function fakeChild(stdoutLines: string[], exitCode: number, stderrLines: string[] = []): Child {
  return {
    pid: 1234,
    stdin: null,
    stdout: Readable.from(stdoutLines),
    stderr: (() => {
      const r = Readable.from(stderrLines)
      // add setEncoding mock for cli.ts
      ;(r as any).setEncoding = () => {}
      return r
    })() as any,
    exitCode: null,
    signalCode: null,
    exited: Promise.resolve(exitCode),
    kill: () => {},
  }
}

const collect = (stream: Stream.Stream<LLMEvent, never>) => Effect.runPromise(Effect.scoped(Stream.runCollect(stream)))

describe("claudeExec", () => {
  test("spawn failure emits providerError", async () => {
    _resetClaudeTranslateState()
    const stream = claudeExec({ cwd: ".", prompt: "hi", spawner: () => ({ spawnError: new Error("ENOENT") }) as unknown as Child })
    const events = await collect(stream)
    expect(events.some((e) => LLMEvent.is.providerError(e))).toBe(true)
  })

  test("streams assistant frame then finish on exit 0", async () => {
    _resetClaudeTranslateState()
    const lines = [
      '{"type":"assistant","message":{"content":[{"type":"text","text":"hello"}]}}\n',
      '{"type":"result","is_error":false}\n',
    ]
    const stream = claudeExec({ cwd: ".", prompt: "hi", spawner: () => fakeChild(lines, 0) })
    const events = await collect(stream)
    expect(events.some((e) => LLMEvent.is.textDelta(e))).toBe(true)
    expect(events.some((e) => LLMEvent.is.finish(e))).toBe(true)
  })

  test("malformed line is ignored (null frame)", async () => {
    _resetClaudeTranslateState()
    const lines = ["not-json\n", '{"type":"assistant","message":{"content":[{"type":"text","text":"ok"}]}}\n']
    const stream = claudeExec({ cwd: ".", prompt: "hi", spawner: () => fakeChild(lines, 0) })
    const events = await collect(stream)
    expect(events.some((e) => LLMEvent.is.textDelta(e))).toBe(true)
  })

  test("non-zero exit emits providerError", async () => {
    _resetClaudeTranslateState()
    const stream = claudeExec({ cwd: ".", prompt: "hi", spawner: () => fakeChild(["not-json\n"], 1) })
    const events = await collect(stream)
    expect(events.some((e) => LLMEvent.is.providerError(e))).toBe(true)
  })

  test("result is_error emits providerError before finish", async () => {
    _resetClaudeTranslateState()
    const lines = ['{"type":"result","is_error":true,"result":"not logged in"}\n']
    const stream = claudeExec({ cwd: ".", prompt: "hi", spawner: () => fakeChild(lines, 1) })
    const events = await collect(stream)
    expect(events.some((e) => LLMEvent.is.providerError(e))).toBe(true)
  })

  test("cancellation emits finish unknown", async () => {
    _resetClaudeTranslateState()
    const ac = new AbortController()
    ac.abort()
    const lines = ['{"type":"assistant","message":{"content":[{"type":"text","text":"hi"}]}}\n']
    let killed = 0
    const child = { ...fakeChild(lines, 0), kill: () => void (killed += 1) }
    const stream = claudeExec({ cwd: ".", prompt: "hi", signal: ac.signal, spawner: () => child })
    const events = await collect(stream)
    const fin = events.find((e) => LLMEvent.is.finish(e)) as any
    expect(fin?.reason).toBe("unknown")
    expect(killed).toBe(1)
  })

  test("no double-kill: scope release cleans up once (no hang)", async () => {
    _resetClaudeTranslateState()
    const child = fakeChild(['{"type":"assistant","message":{"content":[{"type":"text","text":"x"}]}}\n'], 0)
    const stream = claudeExec({ cwd: ".", prompt: "hi", spawner: () => child })
    const events = await collect(stream)
    expect(events.some((e) => LLMEvent.is.finish(e))).toBe(true)
    // second collect of same factory must not reuse previous child (no double-kill)
    _resetClaudeTranslateState()
    const events2 = await collect(claudeExec({ cwd: ".", prompt: "hi", spawner: () => fakeChild([], 0) }))
    expect(events2.some((e) => LLMEvent.is.finish(e))).toBe(true)
  })

  test("streaming partial deltas concatenate", async () => {
    _resetClaudeTranslateState()
    const lines = [
      '{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"hel"}}}\n',
      '{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"lo"}}}\n',
      '{"type":"stream_event","event":{"type":"content_block_stop"}}\n',
    ]
    const stream = claudeExec({ cwd: ".", prompt: "hi", spawner: () => fakeChild(lines, 0) })
    const events = await collect(stream)
    const deltas = events.filter((e) => e.type === "text-delta").map((e: any) => e.text).join("")
    expect(deltas).toBe("hello")
  })

  test("resume passes the session id via --resume", async () => {
    _resetClaudeTranslateState()
    let command: string[] = []
    const stream = claudeExec({
      cwd: ".",
      prompt: "follow up",
      sessionId: "ses-abc-123",
      spawner: (cmd) => {
        command = cmd
        return fakeChild([], 0)
      },
    })
    await collect(stream)
    expect(command).toEqual([
      "claude",
      "--verbose",
      "--print",
      "--output-format",
      "stream-json",
      "--include-partial-messages",
      "--resume",
      "ses-abc-123",
      "-p",
      "follow up",
    ])
  })

  test("captures the session id from system init", async () => {
    _resetClaudeTranslateState()
    let seen: string | undefined
    const lines = ['{"type":"system","subtype":"init","session_id":"ses-abc-123"}\n']
    const stream = claudeExec({
      cwd: ".",
      prompt: "hi",
      onSessionId: (id) => {
        seen = id
      },
      spawner: () => fakeChild(lines, 0),
    })
    await collect(stream)
    expect(seen).toBe("ses-abc-123")
  })
})
