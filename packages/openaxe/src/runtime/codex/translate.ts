/**
 * Translate Codex CLI stream frames into LLMEvent.
 *
 * `codex exec --json` emits newline-delimited JSON. The schema is version-
 * dependent and has changed across 0.147→0.151: we have observed
 *   thread.started / item.completed {item.type error} / turn.started /
 *   error {message json-string} / turn.failed {error.message}
 * on failure paths, plus the documented agent_message / reasoning / tool_call
 * shapes on success paths. The translator tolerates both and falls back to
 * raw-text emission so a response is never silently dropped.
 */
import { LLMEvent } from "@opencode-ai/llm"

/**
 * Per-stream translator state. Create one instance per stream (e.g. per
 * `codexExec` call) so concurrent streams never share text/tool id counters.
 */
export interface CodexTranslator {
  readonly translate: (frame: Record<string, unknown>) => readonly LLMEvent[] | undefined
  readonly reset: () => void
}

export function createCodexTranslator(): CodexTranslator {
  let textCounter = 0
  let toolCounter = 0

  function translateItemCompleted(item: Record<string, unknown> | undefined): readonly LLMEvent[] | undefined {
    if (!item) return undefined
    const t = typeof item.type === "string" ? item.type : ""
    if (t === "error") {
      const msg = typeof item.message === "string" ? item.message : "Codex reported an error"
      // ponytail: code mode fails closed by design — advisory, execution already succeeded
      if (msg.includes("Code Mode is unavailable")) return undefined
      return [LLMEvent.providerError({ message: msg, retryable: false })]
    }
    if (t === "agent_message" || t === "agentMessage") {
      return translateAgentMessage(item as Record<string, unknown>)
    }
    if (t === "reasoning") {
      return translateReasoning(item as Record<string, unknown>)
    }
    if (t === "tool_call" || t === "toolCall") {
      return translateToolCall(item as Record<string, unknown>)
    }
    if (t === "tool_call_output" || t === "toolCallOutput") return undefined
    // Unknown item type: if it carries text, surface it.
    return translateUnknown(item)
  }

  function translateAgentMessage(message: Record<string, unknown> | undefined): readonly LLMEvent[] | undefined {
    if (!message) return undefined
    // payload.message may itself be the content container, or message.content.
    const content = (message.content ?? message.text ?? message.message) as unknown
    const events: LLMEvent[] = []
    if (Array.isArray(content)) {
      for (const part of content) {
        const p = part as Record<string, unknown>
        if (p.type === "text" && typeof p.text === "string") {
          const id = `codex-text-${textCounter++}`
          events.push(LLMEvent.textStart({ id }), LLMEvent.textDelta({ id, text: p.text }), LLMEvent.textEnd({ id }))
        } else if (typeof p.text === "string" && p.text.length) {
          const id = `codex-text-${textCounter++}`
          events.push(LLMEvent.textStart({ id }), LLMEvent.textDelta({ id, text: p.text }), LLMEvent.textEnd({ id }))
        } else if (p.type === "tool_call") {
          const t = translateToolCall(p)
          if (t) events.push(...t)
        }
      }
    } else if (typeof content === "string") {
      const id = `codex-text-${textCounter++}`
      events.push(LLMEvent.textStart({ id }), LLMEvent.textDelta({ id, text: content }), LLMEvent.textEnd({ id }))
    } else if (typeof message.text === "string" && message.text.length) {
      const id = `codex-text-${textCounter++}`
      events.push(LLMEvent.textStart({ id }), LLMEvent.textDelta({ id, text: message.text }), LLMEvent.textEnd({ id }))
    }
    return events.length ? events : undefined
  }

  function translateReasoning(payload: Record<string, unknown>): readonly LLMEvent[] | undefined {
    const summary = payload.summary ?? payload.text ?? payload.content
    if (Array.isArray(summary)) {
      const text = summary
        .map((s) => (typeof s === "string" ? s : (s as Record<string, unknown>)?.text))
        .filter((s): s is string => typeof s === "string")
        .join("\n")
      if (!text) return undefined
      const id = `codex-reasoning-${textCounter++}`
      return [LLMEvent.reasoningStart({ id }), LLMEvent.reasoningDelta({ id, text }), LLMEvent.reasoningEnd({ id })]
    }
    if (typeof summary === "string" && summary.length) {
      const id = `codex-reasoning-${textCounter++}`
      return [LLMEvent.reasoningStart({ id }), LLMEvent.reasoningDelta({ id, text: summary }), LLMEvent.reasoningEnd({ id })]
    }
    return undefined
  }

  function translateToolCall(payload: Record<string, unknown>): readonly LLMEvent[] | undefined {
    const name =
      typeof payload.name === "string" ? payload.name : typeof payload.tool_name === "string" ? (payload.tool_name as string) : ""
    if (!name) return undefined
    const id = `codex-tool-${toolCounter++}`
    let input: unknown = payload.arguments ?? payload.input ?? payload.args
    if (typeof input === "string") {
      try {
        input = JSON.parse(input)
      } catch {
        input = { raw: input }
      }
    }
    return [
      LLMEvent.toolInputStart({ id, name }),
      LLMEvent.toolCall({ id, name, input, providerExecuted: true }),
      LLMEvent.toolInputEnd({ id, name }),
    ]
  }

  function translateUnknown(frame: Record<string, unknown>): readonly LLMEvent[] | undefined {
    const text = frame.text ?? frame.content ?? frame.message
    if (typeof text === "string" && text.length > 0) {
      const id = `codex-text-${textCounter++}`
      return [LLMEvent.textStart({ id }), LLMEvent.textDelta({ id, text }), LLMEvent.textEnd({ id })]
    }
    return undefined
  }

  function translate(frame: Record<string, unknown>): readonly LLMEvent[] | undefined {
    const type = typeof frame.type === "string" ? frame.type : ""
    const payload = (frame.payload ?? {}) as Record<string, unknown>

    switch (type) {
      // ---- legacy / success-path shapes (keep for version tolerance) ----
      case "agent_message":
        return translateAgentMessage(payload.message as Record<string, unknown> | undefined)
      case "reasoning":
        return translateReasoning(payload)
      case "tool_call":
        return translateToolCall(payload)
      case "tool_call_output":
        return undefined
      case "error": {
        // Observed: {type:"error", message:"{\"payload\":...}"} where message is a
        // JSON-stringified payload, or a plain string.
        const raw = typeof payload.message === "string" ? payload.message : typeof frame.message === "string" ? (frame.message as string) : ""
        if (!raw) return undefined
        // Try to unwrap a JSON-stringified inner payload that itself contains a message.
        let msg = raw
        try {
          const inner = JSON.parse(raw) as Record<string, unknown>
          const innerMsg = (inner.payload as Record<string, unknown> | undefined)?.message ?? inner.message
          if (typeof innerMsg === "string" && innerMsg.length) msg = innerMsg
        } catch {
          // not JSON — use raw
        }
        return [LLMEvent.providerError({ message: msg || "Codex reported an error", retryable: false })]
      }

      // ---- current exec --json shapes (0.150+) ----
      case "item.completed":
        return translateItemCompleted((frame.item ?? payload.item) as Record<string, unknown> | undefined)
      case "turn.failed": {
        const errObj = (payload.error ?? (frame as Record<string, unknown>).error) as Record<string, unknown> | undefined
        const msg = typeof errObj?.message === "string" ? errObj.message : typeof payload.message === "string" ? (payload.message as string) : "Codex turn failed"
        return [LLMEvent.providerError({ message: msg, retryable: false })]
      }
      case "thread.started":
      case "turn.started":
      case "turn.completed":
      case "session_meta":
      case "checkpoint":
      case "config":
      case "init_message":
      case "turn_meta":
        return undefined

      default:
        return translateUnknown(frame)
    }
  }

  function reset() {
    textCounter = 0
    toolCounter = 0
  }

  return { translate, reset }
}

// Legacy single-instance entry point. Prefer createCodexTranslator() (one
// instance per stream) so concurrent streams stay isolated.
const defaultTranslator = createCodexTranslator()

export function translateCodexFrame(frame: Record<string, unknown>): readonly LLMEvent[] | undefined {
  return defaultTranslator.translate(frame)
}

export function _resetCodexTranslateState() {
  defaultTranslator.reset()
}

export function finishEvent(reason: "stop" | "error"): LLMEvent {
  return LLMEvent.finish({ reason })
}
