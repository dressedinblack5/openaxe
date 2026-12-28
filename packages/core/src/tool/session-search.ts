export * as SessionSearchTool from "./session-search"

import { ToolFailure } from "@opencode-ai/llm"
import { Effect, Layer, Schema } from "effect"
import { FTSIndex } from "../database/fts"
import { PermissionV2 } from "../permission"
import { PositiveInt } from "../schema"
import { SessionSchema } from "../session/schema"
import { Tool } from "./tool"
import { Tools } from "./tools"

export const name = "session_search"

export const Input = Schema.Struct({
  query: Schema.String.annotate({ description: "Search terms to match against past session messages" }),
  limit: Schema.optional(PositiveInt.check(Schema.isLessThanOrEqualTo(50))).annotate({
    description: "Maximum results to return (default 10)",
  }),
  sessionID: Schema.optional(SessionSchema.ID).annotate({
    description: "Restrict the search to a single session",
  }),
  since: Schema.optional(Schema.String).annotate({
    description: 'At or after UTC ISO 8601, e.g. "2026-11-01" or "2026-11-01T12:00:00Z".',
  }),
  until: Schema.optional(Schema.String).annotate({
    description: "At or before UTC ISO 8601 (date includes full day).",
  }),
  sort: Schema.optional(Schema.Literals(["relevance", "recent"])).annotate({
    description: 'Search order; default "relevance" ("recent" = newest message first).',
  }),
})

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:\d{2})?)?$/

function parseDate(value: string, bound: "start" | "end"): number | undefined {
  const match = ISO_DATE.exec(value)
  if (!match) return undefined
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const hasTime = match[4] !== undefined
  const tz = match[8]
  const iso = hasTime
    ? tz
      ? value
      : `${value}Z`
    : `${match[1]}-${match[2]}-${match[3]}T${bound === "end" ? "23:59:59.999" : "00:00:00.000"}Z`
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return undefined
  const date = new Date(ms)
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return undefined
  return ms
}

export const Output = Schema.Array(
  Schema.Struct({
    sessionID: Schema.String,
    sessionTitle: Schema.String,
    snippet: Schema.String,
  }),
)

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const tools = yield* Tools.Service
    const fts = yield* FTSIndex.Service
    const permission = yield* PermissionV2.Service

    yield* tools
      .register({
        [name]: Tool.make({
          description:
            "Search past session messages across the workspace by full-text query. Returns the matching message with its session title and a snippet of surrounding text. Use this to recall prior decisions, implementations, and conversations before starting new work.",
          input: Input,
          output: Output,
          execute: (input, context) =>
            Effect.gen(function* () {
              yield* permission.assert({
                action: name,
                resources: [input.query],
                save: ["*"],
                metadata: { query: input.query, limit: input.limit, sessionID: input.sessionID },
                sessionID: context.sessionID,
                agent: context.agent,
                source: { type: "tool", messageID: context.assistantMessageID, callID: context.toolCallID },
              })
              const since = input.since === undefined ? undefined : parseDate(input.since, "start")
              if (input.since !== undefined && since === undefined)
                return yield* new ToolFailure({
                  message: `Invalid since date ${JSON.stringify(input.since)}. Use UTC ISO 8601 (e.g. 2026-11-01 or 2026-11-01T12:00:00Z).`,
                })
              const until = input.until === undefined ? undefined : parseDate(input.until, "end")
              if (input.until !== undefined && until === undefined)
                return yield* new ToolFailure({
                  message: `Invalid until date ${JSON.stringify(input.until)}. Use UTC ISO 8601 (e.g. 2026-11-01 or 2026-11-01T12:00:00Z).`,
                })
              if (since !== undefined && until !== undefined && since > until)
                return yield* new ToolFailure({ message: `Invalid date range: since is after until.` })
              const results = yield* fts.search(input.query, {
                limit: input.limit ?? 10,
                sessionID: input.sessionID,
                since,
                until,
                sort: input.sort,
              })
              return results.map((result) => ({
                sessionID: result.sessionID,
                sessionTitle: result.sessionTitle,
                snippet: result.snippet,
              }))
            }).pipe(
              Effect.mapError(() => new ToolFailure({ message: `Unable to search sessions for ${input.query}` })),
            ),
        }),
      })
      .pipe(Effect.orDie)
  }),
)
