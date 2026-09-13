import { describe, expect, test } from "bun:test"
import { _resetClaudeTranslateState, translateClaudeFrame } from "@/runtime/claude/translate"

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
})
