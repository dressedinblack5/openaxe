import { describe, expect, mock, test, beforeEach } from "bun:test"
import { Effect, Fiber, Stream } from "effect"
import { LLMEvent } from "@opencode-ai/llm"
import type { ClaudeExecOptions } from "@/runtime/claude/cli"

const seenCalls: ClaudeExecOptions[] = []

await mock.module("../../../src/runtime/claude/cli", () => ({
  claudeExec: (options: ClaudeExecOptions) => {
    seenCalls.push(options)
    if (options.sessionId === "old-claude-id") {
      return Stream.make(
        LLMEvent.providerError({ message: "Session old-claude-id not found (unknown session)", retryable: false }),
      )
    }
    options.onSessionId?.("new-claude-id")
    return Stream.make(LLMEvent.finish({ reason: "stop" }))
  },
}))

// Dynamic import so the mock above registers before ./cli is resolved.
const { _acquireSessionSlot, _claudeSessionMap, claudeRuntime } = await import("../../../src/runtime/claude/index")

const collect = (stream: Stream.Stream<LLMEvent, never>) => Effect.runPromise(Effect.scoped(Stream.runCollect(stream)))

const baseInput = { model: "runtime:claude:claude-sonnet-4-6", prompt: "hi", attachments: [], cwd: "." } as const

describe("claudeRuntime session hardening", () => {
  beforeEach(() => {
    seenCalls.length = 0
    _claudeSessionMap.clear()
  })

  test("failed resume evicts, retries fresh, and emits a fresh-start notice", async () => {
    _claudeSessionMap.set("oa-1", "old-claude-id")
    const events = [...(await collect(claudeRuntime.stream({ ...baseInput, sessionId: "oa-1" })))]
    const errors = events.filter((e) => LLMEvent.is.providerError(e)) as unknown as Array<{ message: string }>
    expect(errors).toHaveLength(1)
    expect(errors[0]!.message).toMatch(/Previous Claude session old-claude-id unavailable.*started a new session/)
    expect(events.some((e) => LLMEvent.is.finish(e))).toBe(true)
    expect(seenCalls.map((c) => c.sessionId)).toEqual(["old-claude-id", undefined])
    expect(_claudeSessionMap.get("oa-1")).toBe("new-claude-id")
  })

  test("interrupted waiter does not strand the session chain", async () => {
    const id = "oa-gate-interrupt"
    const releaseHolder = await Effect.runPromise(_acquireSessionSlot(id))
    const waiter = Effect.runFork(_acquireSessionSlot(id))
    // Let the waiter register its gate before interrupting (same sequencing
    // style as the abort-timing tests in cli.test.ts).
    await new Promise((r) => setTimeout(r, 20))
    await Effect.runPromise(Fiber.interrupt(waiter))
    // The abandoned waiter auto-releases on the holder's release, so the next
    // acquirer resolves instead of hanging on a dead promise. The holder
    // releases while the next acquire is pending (releasing first would
    // serialize them and prove nothing).
    const pendingNext = Effect.runPromise(_acquireSessionSlot(id).pipe(Effect.timeout("5 seconds")))
    releaseHolder()
    const releaseNext = await pendingNext
    releaseNext()
    // Idempotent release: double-release is a no-op, chain still drains.
    releaseNext()
    const releaseLast = await Effect.runPromise(_acquireSessionSlot(id).pipe(Effect.timeout("5 seconds")))
    releaseLast()
  })

  test("image attachments are a clear providerError, never a silent drop", async () => {
    const events = [
      ...(await collect(
        claudeRuntime.stream({
          ...baseInput,
          attachments: [
            {
              data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
              mime: "image/png",
              filename: "dot.png",
            },
          ],
        }),
      )),
    ]
    expect(seenCalls).toHaveLength(0)
    const err = events.find((e) => LLMEvent.is.providerError(e)) as unknown as { message?: string } | undefined
    expect(err?.message).toMatch(/not supported on the Claude runtime/)
  })

  test("skipped attachments log a warning", async () => {
    const warns: unknown[][] = []
    const orig = console.warn
    console.warn = (...args: unknown[]) => {
      warns.push(args)
    }
    try {
      await collect(
        claudeRuntime.stream({
          ...baseInput,
          attachments: [{ data: "aGVsbG8=", mime: "text/plain", filename: "note.txt" }],
        }),
      )
    } finally {
      console.warn = orig
    }
    expect(warns.some((args) => String(args[0]).includes("skipped 1"))).toBe(true)
  })
})
