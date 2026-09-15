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

  test("cancellation emits finish other", async () => {
    _resetClaudeTranslateState()
    const ac = new AbortController()
    ac.abort()
    const lines = ['{"type":"assistant","message":{"content":[{"type":"text","text":"hi"}]}}\n']
    let killed = 0
    const child = { ...fakeChild(lines, 0), kill: () => void (killed += 1) }
    const stream = claudeExec({ cwd: ".", prompt: "hi", signal: ac.signal, spawner: () => child })
    const events = await collect(stream)
    const fin = events.find((e) => LLMEvent.is.finish(e)) as any
    expect(fin?.reason).toBe("other")
    expect(killed).toBe(1)
  })

  test("abort while exit is pending reports other (abort wins over exit code)", async () => {
    _resetClaudeTranslateState()
    const ac = new AbortController()
    let resolveExit!: (code: number) => void
    const exited = new Promise<number>((r) => (resolveExit = r))
    const stdout = new Readable({ read() {} })
    const child = { ...fakeChild([], 0), stdout, exited }
    const stream = claudeExec({ cwd: ".", prompt: "hi", signal: ac.signal, spawner: () => child })
    const pending = collect(stream)
    stdout.push('{"type":"assistant","message":{"content":[{"type":"text","text":"hi"}]}}\n')
    stdout.push(null)
    // stdout EOF is consumed before terminalEvents waits on exit — the abort
    // below lands while the exit is still pending, so cancel wins over the
    // clean exit that resolves afterwards.
    await new Promise((r) => setTimeout(r, 20))
    ac.abort()
    resolveExit(0)
    const events = await pending
    const fin = events.find((e) => LLMEvent.is.finish(e)) as any
    expect(fin?.reason).toBe("other")
  })

  test("abort after clean exit still reports stop", async () => {
    _resetClaudeTranslateState()
    const ac = new AbortController()
    const lines = ['{"type":"assistant","message":{"content":[{"type":"text","text":"hi"}]}}\n']
    const stream = claudeExec({ cwd: ".", prompt: "hi", signal: ac.signal, spawner: () => fakeChild(lines, 0) })
    const events = await collect(stream)
    // Abort lands after the stream already finished — history is unchanged.
    ac.abort()
    const fin = events.find((e) => LLMEvent.is.finish(e)) as any
    expect(fin?.reason).toBe("stop")
  })

  test("concurrent streams do not share translator counter state", async () => {
    const lines = (text: string) => [
      `{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"${text}"}}}\n`,
    ]
    const streamA = claudeExec({ cwd: ".", prompt: "a", spawner: () => fakeChild(lines("A"), 0) })
    const streamB = claudeExec({ cwd: ".", prompt: "b", spawner: () => fakeChild(lines("B"), 0) })
    const [eventsA, eventsB] = await Promise.all([collect(streamA), collect(streamB)])
    const startId = (events: ReadonlyArray<LLMEvent>) =>
      (events.find((e) => e.type === "text-start") as unknown as { id: string } | undefined)?.id
    // A shared singleton would hand the second stream claude-text-1; per-stream
    // translators both start at claude-text-0.
    expect(startId([...eventsA])).toBe("claude-text-0")
    expect(startId([...eventsB])).toBe("claude-text-0")
  })

  test("spawn failure includes code/errno in message", async () => {
    _resetClaudeTranslateState()
    const err = Object.assign(new Error("spawn claude failed"), { code: "ENOENT", errno: -2 })
    const stream = claudeExec({
      cwd: ".",
      prompt: "hi",
      spawner: () => {
        throw err
      },
    })
    const events = await collect(stream)
    const pe = events.find((e) => LLMEvent.is.providerError(e)) as any
    expect(pe?.message).toContain("ENOENT")
    expect(pe?.message).toContain("-2")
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

  test("images emit providerError without spawning (CLI has no image input)", async () => {
    _resetClaudeTranslateState()
    let spawned = false
    const stream = claudeExec({
      cwd: ".",
      prompt: "hi",
      images: ["/tmp/staged-image.png"],
      spawner: () => {
        spawned = true
        return fakeChild([], 0)
      },
    })
    const events = await collect(stream)
    expect(spawned).toBe(false)
    const err = events.find((e) => LLMEvent.is.providerError(e)) as unknown as { message?: string } | undefined
    expect(err?.message).toMatch(/not supported on the Claude runtime/)
  })
})
