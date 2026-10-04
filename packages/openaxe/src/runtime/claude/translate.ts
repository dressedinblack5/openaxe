/**
 * Translate Claude CLI stream-json frames into LLMEvent.
 *
 * Observed shapes (claude --verbose --print --output-format stream-json):
 *  - {type:"system",subtype:"init"}  -> ignore
 *  - {type:"assistant", message:{content:[{type:"text",text}...]}} -> text
 *  - {type:"stream_event", event:{type:"content_block_delta", delta:{type:"text_delta",text}}} -> incremental delta
 *  - {type:"result", is_error, subtype, result} -> error or ignored (finish handled by exit code)
 * Tolerates thinking/tool_use payloads; unknown frames fallback to raw text.
 */
import { LLMEvent } from "@opencode-ai/llm"

/**
 * Per-stream translator state. Create one instance per stream (e.g. per
 * `claudeExec` call) so concurrent streams never share text/tool id counters
 * or open-text tracking.
 */
export interface ClaudeTranslator {
  readonly translate: (frame: Record<string, unknown>) => readonly LLMEvent[] | undefined
  readonly reset: () => void
}

export function createClaudeTranslator(): ClaudeTranslator {
  let textCounter = 0
  let toolCounter = 0
  let currentTextId: string | null = null
  const startedIds = new Set<string>()

  function startText(): string {
    const id = `claude-text-${textCounter++}`
    currentTextId = id
    return id
  }

  function ensureTextId(): string {
    if (currentTextId) return currentTextId
    return startText()
  }

  function translateAssistant(message: Record<string, unknown> | undefined): readonly LLMEvent[] | undefined {
    if (!message) return undefined
    const content = message.content as unknown
    const events: LLMEvent[] = []
    if (Array.isArray(content)) {
      for (const part of content) {
        const p = part as Record<string, unknown>
        if (p.type === "text" && typeof p.text === "string" && p.text.length) {
          const id = startText()
          events.push(LLMEvent.textStart({ id }), LLMEvent.textDelta({ id, text: p.text }), LLMEvent.textEnd({ id }))
          currentTextId = null
        } else if (p.type === "thinking" && typeof p.text === "string" && p.text.length) {
          const id = `claude-reasoning-${textCounter++}`
          events.push(LLMEvent.reasoningStart({ id }), LLMEvent.reasoningDelta({ id, text: p.text }), LLMEvent.reasoningEnd({ id }))
        } else if (p.type === "tool_use" || p.type === "tool_call") {
          const t = translateToolUse(p)
          if (t) events.push(...t)
        } else if (typeof p.text === "string" && p.text.length) {
          const id = startText()
          events.push(LLMEvent.textStart({ id }), LLMEvent.textDelta({ id, text: p.text }), LLMEvent.textEnd({ id }))
          currentTextId = null
        }
      }
    } else if (typeof content === "string" && content.length) {
      const id = startText()
      events.push(LLMEvent.textStart({ id }), LLMEvent.textDelta({ id, text: content }), LLMEvent.textEnd({ id }))
      currentTextId = null
    }
    return events.length ? events : undefined
  }

  function translateStreamEvent(ev: Record<string, unknown> | undefined): readonly LLMEvent[] | undefined {
    if (!ev) return undefined
    const t = typeof ev.type === "string" ? ev.type : ""
    if (t === "content_block_delta") {
      const delta = ev.delta as Record<string, unknown> | undefined
      const text = typeof delta?.text === "string" ? (delta.text as string) : typeof ev.text === "string" ? (ev.text as string) : ""
      if (!text) return undefined
      const id = ensureTextId()
      // Emit start on first delta if not yet emitted
      // We emitted start when ensuring id but need to emit textStart event
      // If we just created the id, we haven't emitted start yet — do it now.
      // Detect by checking if we created it this call: peek via counter
      // Simpler: always ensure start was emitted when id created — emit start if needed
      // Track via a set of started ids
      if (!startedIds.has(id)) {
        startedIds.add(id)
        return [LLMEvent.textStart({ id }), LLMEvent.textDelta({ id, text })]
      }
      return [LLMEvent.textDelta({ id, text })]
    }
    if (t === "content_block_start") {
      const block = ev.content_block as Record<string, unknown> | undefined
      if (block?.type === "text" && typeof block.text === "string" && block.text.length) {
        const id = ensureTextId()
        if (!startedIds.has(id)) {
          startedIds.add(id)
          return [LLMEvent.textStart({ id }), LLMEvent.textDelta({ id, text: block.text as string })]
        }
        return [LLMEvent.textDelta({ id, text: block.text as string })]
      }
      const id = startText()
      startedIds.add(id)
      return [LLMEvent.textStart({ id })]
    }
    if (t === "content_block_stop") {
      if (currentTextId && startedIds.has(currentTextId)) {
        const id = currentTextId
        currentTextId = null
        return [LLMEvent.textEnd({ id })]
      }
      return undefined
    }
    // Anthropic SDK shape: {type:"content_block_delta", delta:{type:"text_delta",text}}
    // Already handled. Fallback: direct text field on event
    if (typeof ev.text === "string" && ev.text.length) {
      const id = ensureTextId()
      if (!startedIds.has(id)) {
        startedIds.add(id)
        return [LLMEvent.textStart({ id }), LLMEvent.textDelta({ id, text: ev.text })]
      }
      return [LLMEvent.textDelta({ id, text: ev.text })]
    }
    return undefined
  }

  function translateToolUse(payload: Record<string, unknown>): readonly LLMEvent[] | undefined {
    const name = typeof payload.name === "string" ? payload.name : typeof payload.tool_name === "string" ? (payload.tool_name as string) : ""
    if (!name) return undefined
    const id = `claude-tool-${toolCounter++}`
    let input: unknown = payload.input ?? payload.arguments ?? payload.args
    if (typeof input === "string") {
      try {
        input = JSON.parse(input)
      } catch {
        input = { raw: input }
      }
    }
    return [LLMEvent.toolInputStart({ id, name }), LLMEvent.toolCall({ id, name, input, providerExecuted: true }), LLMEvent.toolInputEnd({ id, name })]
  }

  function translateUnknown(frame: Record<string, unknown>): readonly LLMEvent[] | undefined {
    const text = frame.text ?? frame.content ?? frame.message ?? frame.result
    if (typeof text === "string" && text.length > 0) {
      const id = startText()
      const events: LLMEvent[] = [LLMEvent.textStart({ id }), LLMEvent.textDelta({ id, text }), LLMEvent.textEnd({ id })]
      currentTextId = null
      return events
    }
    return undefined
  }

  function translate(frame: Record<string, unknown>): readonly LLMEvent[] | undefined {
    const type = typeof frame.type === "string" ? frame.type : ""

    switch (type) {
      case "system":
        return undefined
      case "assistant":
        return translateAssistant(frame.message as Record<string, unknown> | undefined)
      case "stream_event":
        return translateStreamEvent((frame.event ?? frame.payload) as Record<string, unknown> | undefined)
      case "content_block_delta":
      case "content_block_start":
      case "content_block_stop": {
        // Some CLIs emit delta directly without wrapper
        return translateStreamEvent(frame)
      }
      case "result": {
        const isError = frame.is_error === true || frame.subtype === "error"
        if (!isError) {
          if (currentTextId) {
            const id = currentTextId
            currentTextId = null
            return [LLMEvent.textEnd({ id })]
          }
          return undefined
        }
        const msg =
          typeof frame.error === "string"
            ? frame.error
            : typeof (frame as Record<string, unknown>).message === "string"
              ? (frame as Record<string, unknown>).message as string
              : typeof frame.result === "string" && frame.result.length
                ? frame.result as string
                : "Claude reported an error"
        // Emit provider error and close any open text so caller sees a terminal.
        const events: LLMEvent[] = []
        if (currentTextId) {
          events.push(LLMEvent.textEnd({ id: currentTextId }))
          currentTextId = null
        }
        events.push(LLMEvent.providerError({ message: msg, retryable: false }))
        return events
      }
      case "error": {
        const msg = typeof frame.message === "string" ? frame.message : typeof frame.error === "string" ? (frame.error as string) : "Claude reported an error"
        return [LLMEvent.providerError({ message: msg, retryable: false })]
      }
      default:
        return translateUnknown(frame)
    }
  }

  function reset() {
    textCounter = 0
    toolCounter = 0
    currentTextId = null
    startedIds.clear()
  }

  return { translate, reset }
}

// Legacy single-instance entry point. Prefer createClaudeTranslator() (one
// instance per stream) so concurrent streams stay isolated.
const defaultTranslator = createClaudeTranslator()

export function translateClaudeFrame(frame: Record<string, unknown>): readonly LLMEvent[] | undefined {
  return defaultTranslator.translate(frame)
}

// Exported for tests to reset global counters between cases.
export function _resetClaudeTranslateState() {
  defaultTranslator.reset()
}
