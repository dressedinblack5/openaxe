import { LLMEvent } from "@opencode-ai/llm"
import type { RuntimeEvent } from "./types.js"

/**
 * Host translator: neutral RuntimeEvent -> internal LLMEvent.
 * Never throws — unknown events are dropped safely.
 * Counter-based ids are per-call; stream-level grouping uses scoped counters.
 */

// ponytail: per-translation ephemeral counters; cheap and deterministic for tests
let seq = 0
function nextId(prefix: string): string {
  seq += 1
  return `${prefix}-${seq}`
}

/** Translate ONE public event to zero or more LLMEvents. Fail-safe: unknown -> [] */
export function translateRuntimeEvent(event: RuntimeEvent): readonly LLMEvent[] {
  switch (event.type) {
    case "text": {
      const id = nextId("runtime-text") as unknown as string
      // ponytail: single text event expands to start/delta/end so TUI renders correctly
      return [
        LLMEvent.textStart({ id: id as never }),
        LLMEvent.textDelta({ id: id as never, text: event.text }),
        LLMEvent.textEnd({ id: id as never }),
      ]
    }
    case "reasoning": {
      const id = nextId("runtime-reason") as unknown as string
      return [
        LLMEvent.reasoningStart({ id: id as never }),
        LLMEvent.reasoningDelta({ id: id as never, text: event.text }),
        LLMEvent.reasoningEnd({ id: id as never }),
      ]
    }
    case "tool_call": {
      const tid = event.id || nextId("runtime-tool")
      return [
        LLMEvent.toolInputStart({ id: tid as never, name: event.name }),
        LLMEvent.toolCall({ id: tid as never, name: event.name, input: event.input, providerExecuted: event.providerExecuted ?? true }),
        LLMEvent.toolInputEnd({ id: tid as never, name: event.name }),
      ]
    }
    case "tool_result": {
      return [
        LLMEvent.toolResult({
          id: event.id as never,
          name: event.name,
          result: event.result as never,
          providerExecuted: true,
        } as never),
      ]
    }
    case "error": {
      return [LLMEvent.providerError({ message: event.message, retryable: event.retryable ?? false })]
    }
    default: {
      // ponytail: exhaustive guard — unknown/invalid event fails safely, never throws
      return []
    }
  }
}

/** Wrap a RuntimeEvent stream into an LLMEvent stream. */
import { Stream } from "effect"
export function translateRuntimeStream(stream: Stream.Stream<RuntimeEvent, never>): Stream.Stream<LLMEvent, never> {
  return stream.pipe(Stream.flatMap((ev) => Stream.fromIterable(translateRuntimeEvent(ev))))
}

export * as RuntimeEventTranslator from "./event-translator"
