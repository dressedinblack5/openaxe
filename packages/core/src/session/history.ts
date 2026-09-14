import { and, asc, desc, eq, gt, gte, lt, ne, or } from "drizzle-orm"
import { Effect, Schema } from "effect"
import { Database } from "../database/database"
import { MessageDecodeError } from "./error"
import { SessionMessage } from "./message"
import { SessionSchema } from "./schema"
import { SessionContextEpochTable, SessionMessageTable } from "./sql"

type DatabaseService = Database.Interface["db"]

const decode = Schema.decodeUnknownEffect(SessionMessage.Message)
const decodeBatch = Schema.decodeUnknownEffect(Schema.Array(SessionMessage.Message))

const latestCompaction = Effect.fnUntraced(function* (db: DatabaseService, sessionID: SessionSchema.ID) {
  return yield* db
    .select({ seq: SessionMessageTable.seq })
    .from(SessionMessageTable)
    .where(and(eq(SessionMessageTable.session_id, sessionID), eq(SessionMessageTable.type, "compaction")))
    .orderBy(desc(SessionMessageTable.seq))
    .limit(1)
    .get()
    .pipe(Effect.orDie)
})

const epochQuery = (sessionID: SessionSchema.ID) => (db: DatabaseService) =>
  db
    .select({ baselineSeq: SessionContextEpochTable.baseline_seq })
    .from(SessionContextEpochTable)
    .where(eq(SessionContextEpochTable.session_id, sessionID))
    .get()

const compactionQuery = (sessionID: SessionSchema.ID) => (db: DatabaseService) =>
  db
    .select({ seq: SessionMessageTable.seq })
    .from(SessionMessageTable)
    .where(and(eq(SessionMessageTable.session_id, sessionID), eq(SessionMessageTable.type, "compaction")))
    .orderBy(desc(SessionMessageTable.seq))
    .limit(1)
    .get()

// Single query with subqueries to eliminate N+1 pattern
const messageRowsOptimized = Effect.fnUntraced(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  limit: number,
) {
  const [epochResult, compactionResult] = yield* Effect.all(
    [epochQuery(sessionID)(db), compactionQuery(sessionID)(db)],
    { concurrency: "unbounded" },
  )

  const baselineSeq = epochResult?.baselineSeq
  const compactionSeq = compactionResult?.seq

  const whereClause = sessionMessageFilter(sessionID, compactionSeq, baselineSeq)

  const rows = yield* db
    .select()
    .from(SessionMessageTable)
    .where(whereClause)
    .orderBy(asc(SessionMessageTable.seq))
    .limit(limit)
    .all()
    .pipe(Effect.orDie)
  return rows
})

const messageRows = Effect.fnUntraced(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  compaction: { readonly seq: number } | undefined,
  baselineSeq?: number,
  limit: number = 500,
) {
  const rows = yield* db
    .select()
    .from(SessionMessageTable)
    .where(sessionMessageFilter(sessionID, compaction?.seq, baselineSeq))
    .orderBy(asc(SessionMessageTable.seq))
    .limit(limit)
    .all()
    .pipe(Effect.orDie)
  return rows
})

const decodeMessageRow = (row: typeof SessionMessageTable.$inferSelect) =>
  decode({ ...row.data, id: row.id, type: row.type }).pipe(
    Effect.mapError(
      () =>
        new MessageDecodeError({
          sessionID: SessionSchema.ID.make(row.session_id),
          messageID: SessionMessage.ID.make(row.id),
        }),
    ),
  )

const decodeMessageRowsBatch = (rows: (typeof SessionMessageTable.$inferSelect)[]) =>
  decodeBatch(rows.map((row) => ({ ...row.data, id: row.id, type: row.type }))).pipe(
    Effect.mapError(
      () =>
        new MessageDecodeError({
          sessionID: SessionSchema.ID.make(rows[0]?.session_id ?? ""),
          messageID: SessionMessage.ID.make("unknown"),
        }),
    ),
  )

export const load = Effect.fn("SessionHistory.load")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  limit: number = 500,
) {
  const rows = yield* messageRowsOptimized(db, sessionID, limit).pipe(Effect.orDie)
  const messages = yield* decodeMessageRowsBatch(rows)
  return messages
})

export const loadForRunner = Effect.fn("SessionHistory.loadForRunner")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  baselineSeq: number,
  limit: number = 500,
) {
  return (yield* entriesForRunner(db, sessionID, baselineSeq, limit)).map((entry) => entry.message)
})

export const entriesForRunner = Effect.fn("SessionHistory.entriesForRunner")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  baselineSeq: number,
  limit: number = 500,
) {
  const rows = yield* messageRows(db, sessionID, yield* latestCompaction(db, sessionID), baselineSeq, limit)
  return yield* Effect.forEach(
    rows,
    (row) => decodeMessageRow(row).pipe(Effect.map((message) => ({ seq: row.seq, message }))),
    { concurrency: "unbounded" },
  ).pipe(Effect.mapError(() => new MessageDecodeError({ sessionID, messageID: SessionMessage.ID.make("unknown") })))
})

const sessionMessageFilter = (
  sessionID: SessionSchema.ID,
  compactionSeq: number | undefined,
  baselineSeq: number | undefined,
  cursor?: number,
) =>
  and(
    eq(SessionMessageTable.session_id, sessionID),
    compactionSeq
      ? or(
          gte(SessionMessageTable.seq, compactionSeq),
          baselineSeq === undefined
            ? undefined
            : and(eq(SessionMessageTable.type, "system"), gt(SessionMessageTable.seq, baselineSeq)),
        )
      : undefined,
    baselineSeq === undefined
      ? undefined
      : or(ne(SessionMessageTable.type, "system"), gt(SessionMessageTable.seq, baselineSeq)),
    cursor !== undefined ? lt(SessionMessageTable.seq, cursor) : undefined,
  )

// Cursor-based pagination for runner - loads only recent entries to avoid O(N) per turn
export const entriesForRunnerPaginated = Effect.fn("SessionHistory.entriesForRunnerPaginated")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  baselineSeq: number,
  options?: { readonly cursor?: number; readonly limit?: number },
) {
  const compaction = yield* latestCompaction(db, sessionID)
  const { cursor, limit = 100 } = options ?? {}
  const whereClause = sessionMessageFilter(sessionID, compaction?.seq, baselineSeq, cursor)
  const rows = yield* db
    .select()
    .from(SessionMessageTable)
    .where(whereClause)
    .orderBy(desc(SessionMessageTable.seq))
    .limit(limit + 1)
    .all()
    .pipe(Effect.orDie)
  const more = rows.length > limit
  const slice = more ? rows.slice(0, limit) : rows
  const entries = yield* Effect.forEach(
    slice.reverse(), // Return in ascending order (oldest first)
    (row) => decodeMessageRow(row).pipe(Effect.map((message) => ({ seq: row.seq, message }))),
    { concurrency: "unbounded" },
  ).pipe(Effect.mapError(() => new MessageDecodeError({ sessionID, messageID: SessionMessage.ID.make("unknown") })))
  const nextCursor = more && slice.length > 0 ? slice[slice.length - 1].seq : undefined
  return { entries, more, nextCursor }
})

// Load latest N entries for runner, returned in ascending order (oldest first)
export const loadLatestForRunner = Effect.fn("SessionHistory.loadLatestForRunner")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  baselineSeq: number,
  limit: number = 100,
) {
  const result = yield* entriesForRunnerPaginated(db, sessionID, baselineSeq, { limit })
  return result.entries
})

// ponytail: bounded 1-row load for failInterruptedTools, avoids loading all messages
export const loadLatestAssistant = Effect.fn("SessionHistory.loadLatestAssistant")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
) {
  const row = yield* db
    .select()
    .from(SessionMessageTable)
    .where(and(eq(SessionMessageTable.session_id, sessionID), eq(SessionMessageTable.type, "assistant")))
    .orderBy(desc(SessionMessageTable.seq))
    .limit(1)
    .get()
    .pipe(Effect.orDie)
  if (!row) return undefined
  return yield* decodeMessageRow(row)
})

export { latestCompaction }
export * as SessionHistory from "./history"
