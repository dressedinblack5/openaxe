import { describe, expect, test } from "bun:test"
import { createCodexTranslator, translateCodexFrame } from "@/runtime/codex/translate"

describe("translateCodexFrame", () => {
  test("agent_message with text content emits text events", () => {
    const events = translateCodexFrame({
      type: "agent_message",
      payload: { message: { content: [{ type: "text", text: "hello" }] } },
    })
    expect(events).toBeDefined()
    const kinds = events!.map((e) => e.type)
    expect(kinds).toEqual(["text-start", "text-delta", "text-end"])
    expect(events![1].type).toBe("text-delta")
    if (events![1].type === "text-delta") expect(events![1].text).toBe("hello")
  })

  test("agent_message with string content emits text events", () => {
    const events = translateCodexFrame({
      type: "agent_message",
      payload: { message: { content: "plain" } },
    })!
    expect(events[1].type).toBe("text-delta")
    if (events[1].type === "text-delta") expect(events[1].text).toBe("plain")
  })

  test("reasoning emits reasoning events", () => {
    const events = translateCodexFrame({
      type: "reasoning",
      payload: { summary: [{ text: "think" }, { text: "more" }] },
    })!
    expect(events.map((e) => e.type)).toEqual(["reasoning-start", "reasoning-delta", "reasoning-end"])
  })

  test("tool_call emits tool events with providerExecuted true", () => {
    const events = translateCodexFrame({
      type: "tool_call",
      payload: { name: "read", arguments: '{"file":"a.ts"}' },
    })!
    const types = events.map((e) => e.type)
    expect(types).toEqual(["tool-input-start", "tool-call", "tool-input-end"])
    const toolCall = events[1]
    expect(toolCall.type).toBe("tool-call")
    if (toolCall.type === "tool-call") {
      expect(toolCall.name).toBe("read")
      expect(toolCall.providerExecuted).toBe(true)
      expect(toolCall.input).toEqual({ file: "a.ts" })
    }
  })

  test("tool_call with non-JSON arguments falls back to raw", () => {
    const events = translateCodexFrame({
      type: "tool_call",
      payload: { name: "bash", arguments: "not json" },
    })!
    const toolCall = events[1]
    expect(toolCall.type).toBe("tool-call")
    if (toolCall.type === "tool-call") expect(toolCall.input).toEqual({ raw: "not json" })
  })

  test("tool_call_output is ignored (provider already executed)", () => {
    const events = translateCodexFrame({ type: "tool_call_output", payload: {} })
    expect(events).toBeUndefined()
  })

  test("error emits a providerError", () => {
    const events = translateCodexFrame({ type: "error", payload: { message: "boom" } })!
    expect(events[0].type).toBe("provider-error")
  })

  test("session metadata frames are ignored", () => {
    for (const type of ["session_meta", "checkpoint", "config", "init_message", "turn_meta"]) {
      expect(translateCodexFrame({ type, payload: {} })).toBeUndefined()
    }
  })

  test("unknown frame with text emits raw text", () => {
    const events = translateCodexFrame({ type: "something-else", text: "raw" })!
    expect(events[1].type).toBe("text-delta")
  })

  // Real exec --json schema (0.150+ failure path) — fixtures from live CLI
  test("item.completed with error emits providerError", () => {
    const events = translateCodexFrame({
      type: "item.completed",
      item: { type: "error", message: "usage limit hit" },
    } as unknown as Record<string, unknown>)!
    expect(events[0].type).toBe("provider-error")
    if (events[0].type === "provider-error") expect(events[0].message).toContain("usage limit")
  })

  test("turn.failed emits providerError", () => {
    const events = translateCodexFrame({
      type: "turn.failed",
      payload: { error: { message: "turn failed: quota" } },
    })!
    expect(events[0].type).toBe("provider-error")
  })

  test("thread.started and turn.started are ignored", () => {
    expect(translateCodexFrame({ type: "thread.started", payload: {} })).toBeUndefined()
    expect(translateCodexFrame({ type: "turn.started", payload: {} })).toBeUndefined()
    expect(translateCodexFrame({ type: "turn.completed", payload: {} })).toBeUndefined()
  })

  test("error with JSON-stringified inner payload unwraps message", () => {
    const inner = JSON.stringify({ payload: { message: "inner boom" } })
    const events = translateCodexFrame({ type: "error", payload: { message: inner } })!
    expect(events[0].type).toBe("provider-error")
    if (events[0].type === "provider-error") expect(events[0].message).toBe("inner boom")
  })

  test("item.completed agent_message surfaces text", () => {
    const events = translateCodexFrame({
      type: "item.completed",
      item: { type: "agent_message", content: [{ type: "text", text: "hi from item" }] },
    } as unknown as Record<string, unknown>)!
    expect(events.map((e) => e.type)).toEqual(["text-start", "text-delta", "text-end"])
  })

  test("two interleaved translators keep separate counters", () => {
    const a = createCodexTranslator()
    const b = createCodexTranslator()
    const frame = { type: "agent_message", payload: { message: { content: "hi" } } }
    const ea = a.translate(frame)!
    const eb = b.translate(frame)!
    // Isolated counters: both streams start at codex-text-0 (a shared global
    // counter would hand B codex-text-1).
    expect((ea[0] as { id: string }).id).toBe("codex-text-0")
    expect((eb[0] as { id: string }).id).toBe("codex-text-0")
    const ta = a.translate({ type: "tool_call", payload: { name: "read", arguments: "{}" } })!
    const tb = b.translate({ type: "tool_call", payload: { name: "read", arguments: "{}" } })!
    expect((ta[0] as { id: string }).id).toBe("codex-tool-0")
    expect((tb[0] as { id: string }).id).toBe("codex-tool-0")
  })
})
