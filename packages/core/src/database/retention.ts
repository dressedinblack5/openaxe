import { asc, inArray, lt } from "drizzle-orm"
import { Effect } from "effect"
import { EventSequenceTable } from "../event/sql"
import { SessionTable } from "../session/sql"
import { Flag } from "../flag/flag"
import type { DatabaseShape } from "./database"

// ponytail: sessions are append-only event logs (event ~396MB / part ~221MB
// locally after ~260 sessions). Nothing ever shrank the DB. Opt-in only:
// deletion at boot must never be the default — set
// OPENAXE_DB_RETENTION_DAYS=N to prune sessions idle longer than N days.
const DAY = 86_400_000
const CHUNK = 500

export function retentionDays(value: string | undefined = Flag.OPENAXE_DB_RETENTION_DAYS): number | undefined {
  if (value === undefined) return undefined
  const days = Number.parseInt(value, 10)
  return Number.isFinite(days) && days > 0 ? days : undefined
}

// Deletes sessions idle longer than `days` (resume touches time_updated, so
// active sessions are never candidates). event_sequence delete cascades to
// event rows; session delete cascades to message/part/todo/session_message/
// session_input/session_context_epoch. Runs in the background at boot, so a
// crash mid-prune just leaves work for the next boot — deletes are idempotent
// and chunked oldest-first.
export const pruneOldSessions = Effect.fn("Database.pruneOldSessions")(function* (input: {
  db: DatabaseShape
  days: number
  now?: number
}) {
  const cutoff = (input.now ?? Date.now()) - input.days * DAY
  const stale = yield* input.db
    .select({ id: SessionTable.id })
    .from(SessionTable)
    .where(lt(SessionTable.time_updated, cutoff))
    .orderBy(asc(SessionTable.time_updated))
    .all()
  if (stale.length === 0) return 0
  for (let i = 0; i < stale.length; i += CHUNK) {
    const ids = stale.slice(i, i + CHUNK).map((row) => row.id)
    yield* input.db.delete(EventSequenceTable).where(inArray(EventSequenceTable.aggregate_id, ids)).run()
    yield* input.db.delete(SessionTable).where(inArray(SessionTable.id, ids)).run()
  }
  yield* input.db.run("VACUUM")
  return stale.length
})

export * as DatabaseRetention from "./retention"
