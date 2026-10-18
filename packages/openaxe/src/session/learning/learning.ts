import { Effect, Layer, Context, Schema, Option } from "effect"
import { generateText } from "ai"
import { Config } from "@/config/config"
import { SessionID } from "@/session/schema"
import { Provider } from "@/provider/provider"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { InstallationVersion } from "@opencode-ai/core/installation/version"
import { InstanceRef } from "@/effect/instance-ref"
import { RuntimeFlags } from "@/effect/runtime-flags"
import path from "path"
import { Global } from "@opencode-ai/core/global"
import { GateService, GateServiceStub, decideLearnable, DEFAULT_GATE_MODEL_PATH } from "./gate"

export type ReviewTrigger = "turn_complete" | "tool_complete" | "error_recovery"

export const ReviewInput = Schema.Struct({
  sessionID: SessionID,
  trigger: Schema.Literals(["turn_complete", "tool_complete", "error_recovery"]),
  userMessage: Schema.String,
  assistantMessage: Schema.String,
  agent: Schema.String,
  providerID: Schema.String,
  modelID: Schema.String,
})
export type ReviewInput = Schema.Schema.Type<typeof ReviewInput>

export type ReviewResult = {
  readonly skillUpdates: Array<{ name: string; description: string; reasoning: string; content: string }>
  readonly observations: Array<{ key: string; value: string }>
}

export type ReviewEntry = {
  readonly time: number
  readonly sessionID: string
  readonly trigger: ReviewTrigger
  readonly agent: string
  readonly skills: Array<{ name: string; description: string; reasoning: string; content: string }>
  readonly observations: Array<{ key: string; value: string }>
}

export interface Interface {
  readonly review: (input: ReviewInput) => Effect.Effect<void>
  readonly read: () => Effect.Effect<readonly ReviewEntry[]>
}

/**
 * Extract the JSON payload from an LLM response. Models routinely wrap JSON
 * in markdown fences despite "output ONLY valid JSON" — without this, every
 * fenced response dies at `JSON.parse` and nothing is ever learned (observed
 * live: `learning: response not valid JSON, nothing learned`).
 */
export const extractJsonPayload = (text: string): string => {
  const trimmed = text.trim()
  const fenced = /^```(?:json)?\s*\n?([\s\S]*?)\n?```\s*$/.exec(trimmed)
  const inner = fenced?.[1]
  return (inner ?? trimmed).trim()
}

export class Service extends Context.Service<Service, Interface>()("@opencode/LearningReview") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const fs = yield* FSUtil.Service
    const review = Effect.fn("LearningReview.review")(function* (input: ReviewInput) {
      const config = yield* Effect.serviceOption(Config.Service)
      const cfg = Option.isSome(config) ? yield* config.value.get() : { experimental: undefined }
      const learning = cfg.experimental?.learning
      if (!learning?.review) return

      const providerOpt = yield* Effect.serviceOption(Provider.Service)
      if (Option.isNone(providerOpt)) {
        yield* Effect.logInfo("learning: Provider unavailable")
        return
      }
      const provider = providerOpt.value

      // opencode's free-tier gate only serves OpenCode-client requests; mirror
      // the headers llm/request.ts adds for the main agent path (else 403).
      const flagsOpt = yield* Effect.serviceOption(RuntimeFlags.Service)
      const client = Option.isSome(flagsOpt) ? flagsOpt.value.client : "cli"
      const opencodeProjectID = (yield* InstanceRef)?.project.id

      const systemPrompt = `You are a learning agent. Analyze the conversation turn below and identify if anything should be remembered for future interactions.

Determine if:
1. The assistant made mistakes that should be noted or corrected
2. The user revealed preferences, workflows, or patterns worth remembering
3. New skills should be created or existing ones updated based on this turn

Output ONLY valid JSON:
{
  "skillUpdates": [{ "name": "skill_name", "description": "What this skill does", "reasoning": "Why this was learned", "content": "The skill content/instructions" }],
  "observations": [{ "key": "observation_key", "value": "observation_value" }]
}

If nothing worth learning, return empty arrays.`

      // TF learning gate: skip the LLM review only when the gate confidently
      // decides the turn is NOT learnable. Uncertainty (low confidence, missing
      // model, timeout) always falls through to the LLM path — the gate must
      // never silently suppress learning. Disabled by default.
      const gate = learning.gate
      if (gate?.enabled) {
        const threshold = gate.threshold ?? 0.5
        const gateOpt = yield* Effect.serviceOption(GateService)
        if (Option.isSome(gateOpt)) {
          const decision = yield* decideLearnable(
            input.userMessage,
            input.assistantMessage,
            gate.modelPath ?? DEFAULT_GATE_MODEL_PATH,
          ).pipe(
            Effect.provideService(GateService, gateOpt.value),
            Effect.timeout("500 millis"),
            Effect.catch(() => Effect.succeed(undefined)),
          )
          if (decision) {
            yield* Effect.logInfo("learning: gate decision", {
              learnable: decision.learnable,
              confidence: decision.confidence,
              threshold,
            })
            if (!decision.learnable && decision.confidence >= threshold) {
              yield* Effect.logInfo("learning: gate skipped LLM review", {
                learnable: decision.learnable,
                confidence: decision.confidence,
                threshold,
              })
              return
            }
          }
        }
      }

      const result = yield* Effect.gen(function* () {
        const candidates = [
          { provider: learning.provider ?? input.providerID, model: learning.model ?? input.modelID },
          ...(learning.fallback ?? []),
        ]
        for (const candidate of candidates) {
          const providerID = ProviderV2.ID.make(candidate.provider)
          const modelID = ModelV2.ID.make(candidate.model)
          yield* Effect.logInfo("learning: review started", { providerID, modelID })

          const headers: Record<string, string> = providerID.startsWith("opencode")
            ? {
                ...(opencodeProjectID ? { "x-opencode-project": opencodeProjectID } : {}),
                "x-opencode-session": input.sessionID,
                "x-opencode-request": input.sessionID,
                "x-opencode-client": client,
                "User-Agent": `opencode/${InstallationVersion}`,
              }
            : {}

          const model = yield* provider.getModel(providerID, modelID).pipe(
            Effect.tapError(() => Effect.logWarning("learning: model not found", { providerID, modelID })),
            Effect.catch(() => Effect.succeed(undefined)),
          )
          if (!model) continue

          const language = yield* provider.getLanguage(model).pipe(
            Effect.tapError(() => Effect.logWarning("learning: language model init failed", { providerID, modelID })),
            Effect.catch(() => Effect.succeed(undefined)),
          )
          if (!language) continue

          const attempt = yield* Effect.tryPromise(() =>
            generateText({
              model: language,
              system: systemPrompt,
              prompt: `User:\n${input.userMessage}\n\nAssistant:\n${input.assistantMessage}`,
              temperature: 0.1,
              headers,
            }),
          ).pipe(
            Effect.timeout("30 seconds"),
            Effect.catch((err) =>
              Effect.logWarning("learning: review failed", {
                error:
                  err instanceof Error
                    ? err.cause instanceof Error
                      ? err.cause.message
                      : typeof err.cause === "string"
                        ? err.cause
                        : err.message
                    : JSON.stringify(err),
                providerID,
                modelID,
              }).pipe(Effect.as(undefined)),
            ),
          )
          if (attempt) return attempt
        }
        return undefined
      })
      if (!result) return

      const text = result.text
      if (!text) {
        yield* Effect.logInfo("learning: unexpected empty response")
        return
      }

      let parsed: any
      try {
        parsed = JSON.parse(extractJsonPayload(text))
      } catch {
        yield* Effect.logInfo("learning: response not valid JSON, nothing learned")
        return
      }

      const updates = Array.isArray(parsed.skillUpdates) ? parsed.skillUpdates : []
      const observations = Array.isArray(parsed.observations) ? parsed.observations : []
      yield* Effect.logInfo("learning: review done", {
        skillUpdateCount: updates.length,
        observationCount: observations.length,
      })

      // ponytail: persist to JSONL, add read API when consumed
      if (updates.length > 0 || observations.length > 0) {
        yield* Effect.logInfo("learning: review found new items", {
          sessionID: input.sessionID,
          skillUpdateCount: updates.length,
          observationCount: observations.length,
          skillNames: updates.map((u: any) => u.name),
        })

        yield* Effect.scoped(
          Effect.gen(function* () {
            const dir = path.join(Global.Path.data, "learning")
            yield* fs.ensureDir(dir)
            const handle = yield* fs.open(path.join(dir, "reviews.jsonl"), { flag: "a" })
            yield* handle.writeAll(
              new TextEncoder().encode(
                JSON.stringify({
                  time: Date.now(),
                  sessionID: input.sessionID,
                  trigger: input.trigger,
                  agent: input.agent,
                  skills: updates,
                  observations,
                }) + "\n",
              ),
            )
          }),
        ).pipe(Effect.catch((err) => Effect.logWarning("learning: failed to write review", { error: String(err) })))
      }
    })

    const read = Effect.fn("LearningReview.read")(function* () {
      const dir = path.join(Global.Path.data, "learning")
      const file = path.join(dir, "reviews.jsonl")
      const content = yield* fs.readFileString(file).pipe(Effect.catch(() => Effect.succeed(undefined)))
      if (!content) return []
      const entries: ReviewEntry[] = []
      for (const line of content.split("\n").filter(Boolean)) {
        try {
          entries.push(JSON.parse(line))
        } catch {
          continue
        }
      }
      return entries
    })

    return Service.of({ review, read })
  }),
)

import { LayerNode } from "@opencode-ai/core/effect/layer-node"

export const defaultLayer = Layer.provideMerge(layer, GateServiceStub)

export const node = LayerNode.make(defaultLayer, [FSUtil.node])

export * as Learning from "./learning"
