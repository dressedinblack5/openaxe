import { describe, expect, test } from "bun:test"
import { _resetClaudeTranslateState, createClaudeTranslator, translateClaudeFrame } from "@/runtime/claude/translate"

describe("translateClaudeFrame", () => {
  test("assistant with text emits text events", () => {
    _resetClaudeTranslateState()
    const events = translateClaudeFrame({
      type: "assistant",
      message: { content: [{ type: "text", text: "hello" }] },
    } as unknown as Record<string, unknown>)
    expect(events).toBeDefined()
    expect(events!.map((e) => e.type)).toEqual(["text-start", "text-delta", "text-end"])
    if (events![1].type === "text-delta") expect(events![1].text).toBe("hello")
  })

  test("stream_event delta emits delta", () => {
    _resetClaudeTranslateState()
    const events = translateClaudeFrame({
      type: "stream_event",
      event: { type: "content_block_delta", delta: { type: "text_delta", text: "hi" } },
    } as unknown as Record<string, unknown>)
    expect(events).toBeDefined()
    expect(events!.some((e) => e.type === "text-delta")).toBe(true)
  })

  test("result is_error emits providerError", () => {
    _resetClaudeTranslateState()
    const events = translateClaudeFrame({ type: "result", is_error: true, result: "auth failed" } as unknown as Record<string, unknown>)!
    expect(events.some((e) => e.type === "provider-error")).toBe(true)
  })

  test("result success closes open partial and returns text-end", () => {
    _resetClaudeTranslateState()
    translateClaudeFrame({
      type: "stream_event",
      event: { type: "content_block_delta", delta: { type: "text_delta", text: "partial" } },
    } as unknown as Record<string, unknown>)
    const events = translateClaudeFrame({ type: "result", is_error: false } as unknown as Record<string, unknown>)!
    expect(events[0].type).toBe("text-end")
  })

  test("system frame ignored", () => {
    _resetClaudeTranslateState()
    expect(translateClaudeFrame({ type: "system", subtype: "init" } as unknown as Record<string, unknown>)).toBeUndefined()
  })

  test("assistant thinking emits reasoning", () => {
    _resetClaudeTranslateState()
    const events = translateClaudeFrame({
      type: "assistant",
      message: { content: [{ type: "thinking", text: "think" }] },
    } as unknown as Record<string, unknown>)!
    expect(events.map((e) => e.type)).toEqual(["reasoning-start", "reasoning-delta", "reasoning-end"])
  })

  test("tool_use emits providerExecuted true", () => {
    _resetClaudeTranslateState()
    const events = translateClaudeFrame({
      type: "assistant",
      message: { content: [{ type: "tool_use", name: "read", input: { file: "a.ts" } }] },
    } as unknown as Record<string, unknown>)!
    const tc = events.find((e) => e.type === "tool-call") as any
    expect(tc.providerExecuted).toBe(true)
  })

  test("unknown text fallback", () => {
    _resetClaudeTranslateState()
    const events = translateClaudeFrame({ type: "something-else", text: "raw" } as unknown as Record<string, unknown>)!
    expect(events.some((e) => e.type === "text-delta")).toBe(true)
  })

  test("malformed frame without text returns undefined", () => {
    _resetClaudeTranslateState()
    expect(translateClaudeFrame({ type: "unknown" } as unknown as Record<string, unknown>)).toBeUndefined()
  })

  test("two interleaved translators keep separate text ids", () => {
    const a = createClaudeTranslator()
    const b = createClaudeTranslator()
    const delta = (text: string) =>
      ({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text } } }) as unknown as Record<string, unknown>
    const stop = { type: "stream_event", event: { type: "content_block_stop" } } as unknown as Record<string, unknown>

    const ea = a.translate(delta("A"))!
    const eb = b.translate(delta("B"))!
    // Each stream opens its own text block starting at counter 0.
    expect(ea[0].type).toBe("text-start")
    expect(eb[0].type).toBe("text-start")
    const idA = (ea[0] as { id: string }).id
    const idB = (eb[0] as { id: string }).id
    expect(idA).toBe("claude-text-0")
    expect(idB).toBe("claude-text-0")

    // A second delta on A routes to A's open block without a new start.
    const ea2 = a.translate(delta("A2"))!
    expect(ea2.map((e) => e.type)).toEqual(["text-delta"])
    expect((ea2[0] as { id: string }).id).toBe(idA)

    // Closing A ends A's block; B stays open and keeps its own id.
    const endA = a.translate(stop)!
    expect(endA.map((e) => e.type)).toEqual(["text-end"])
    expect((endA[0] as { id: string }).id).toBe(idA)
    const eb2 = b.translate(delta("B2"))!
    expect(eb2.map((e) => e.type)).toEqual(["text-delta"])
    expect((eb2[0] as { id: string }).id).toBe(idB)
  })
})
