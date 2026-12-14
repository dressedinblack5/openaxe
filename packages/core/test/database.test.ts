import { describe, expect, test } from "bun:test"
import fs from "node:fs/promises"
import { existsSync } from "node:fs"
import path from "node:path"
import { Effect } from "effect"
import { SqliteClient } from "@effect/sql-sqlite-bun"
import { EffectDrizzleSqlite } from "@opencode-ai/effect-drizzle-sqlite"
import { legacyDbFiles, migrateLegacyDb } from "@opencode-ai/core/database/database"
import { DatabaseMigration } from "@opencode-ai/core/database/migration"
import { pruneOldSessions, retentionDays } from "@opencode-ai/core/database/retention"
import { EventV2 } from "@opencode-ai/core/event"
import { EventSequenceTable, EventTable } from "@opencode-ai/core/event/sql"
import { ProjectV2 } from "@opencode-ai/core/project"
import { ProjectTable } from "@opencode-ai/core/project/sql"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { SessionSchema } from "@opencode-ai/core/session/schema"
import { MessageTable, PartTable, SessionTable } from "@opencode-ai/core/session/sql"
import { tmpdir } from "./fixture/tmpdir"

const DAY = 86_400_000

describe("Database.migrateLegacyDb", () => {
  test("renames the most recent legacy db (with wal/shm) to openaxe.db", async () => {
    await using tmp = await tmpdir()
    const older = path.join(tmp.path, "opencode-dev.db")
    const newer = path.join(tmp.path, "opencode-feat-x.db")
    await fs.writeFile(older, "dev-db")
    await fs.writeFile(path.join(tmp.path, "opencode-dev.db-wal"), "dev-wal")
    await fs.writeFile(newer, "feat-db")
    await fs.writeFile(path.join(tmp.path, "opencode-feat-x.db-wal"), "feat-wal")
    await fs.writeFile(path.join(tmp.path, "opencode-feat-x.db-shm"), "feat-shm")
    const past = new Date(Date.now() - DAY)
    await fs.utimes(older, past, past)

    migrateLegacyDb(tmp.path)

    expect(await fs.readFile(path.join(tmp.path, "openaxe.db"), "utf8")).toBe("feat-db")
    expect(await fs.readFile(path.join(tmp.path, "openaxe.db-wal"), "utf8")).toBe("feat-wal")
    expect(existsSync(path.join(tmp.path, "openaxe.db-shm"))).toBe(true)
    // older legacy files stay put — history is never deleted by the rename
    expect(await fs.readFile(older, "utf8")).toBe("dev-db")
    expect(existsSync(newer)).toBe(false)
  })

  test("is a no-op when openaxe.db already exists", async () => {
    await using tmp = await tmpdir()
    await fs.writeFile(path.join(tmp.path, "openaxe.db"), "canonical")
    await fs.writeFile(path.join(tmp.path, "opencode.db"), "legacy")

    migrateLegacyDb(tmp.path)

    expect(await fs.readFile(path.join(tmp.path, "openaxe.db"), "utf8")).toBe("canonical")
    expect(await fs.readFile(path.join(tmp.path, "opencode.db"), "utf8")).toBe("legacy")
  })

  test("is a no-op when there are no legacy files", async () => {
    await using tmp = await tmpdir()
    migrateLegacyDb(tmp.path)
    expect(existsSync(path.join(tmp.path, "openaxe.db"))).toBe(false)
  })
})

describe("Database.legacyDbFiles", () => {
  test("lists legacy dbs newest-first with sizes, ignores canonical and unrelated files", async () => {
    await using tmp = await tmpdir()
    await fs.writeFile(path.join(tmp.path, "opencode-dev.db"), "12345")
    await fs.writeFile(path.join(tmp.path, "opencode.db"), "release")
    await fs.writeFile(path.join(tmp.path, "openaxe.db"), "canonical")
    await fs.writeFile(path.join(tmp.path, "unrelated.txt"), "x")
    const past = new Date(Date.now() - DAY)
    await fs.utimes(path.join(tmp.path, "opencode-dev.db"), past, past)

    const files = legacyDbFiles(tmp.path)
    expect(files.map((file) => file.name)).toEqual(["opencode.db", "opencode-dev.db"])
    expect(files[1]?.size).toBe(5)
  })

  test("returns [] for a missing directory", async () => {
    await using tmp = await tmpdir()
    expect(legacyDbFiles(path.join(tmp.path, "does-not-exist"))).toEqual([])
  })
})

describe("Database.retentionDays", () => {
  test("defaults to 90, parses valid values, disables on invalid", () => {
    expect(retentionDays(undefined)).toBeUndefined()
    expect(retentionDays("30")).toBe(30)
    expect(retentionDays("0")).toBeUndefined()
    expect(retentionDays("-5")).toBeUndefined()
    expect(retentionDays("abc")).toBeUndefined()
  })
})

describe("Database.pruneOldSessions", () => {
  test("deletes idle sessions with their events/messages/parts, keeps fresh ones", async () => {
    await using tmp = await tmpdir()
    const now = Date.now()
    const old = now - 91 * DAY
    const projectID = ProjectV2.ID.make("prj_retention_test")
    const oldID = SessionSchema.ID.make("ses_old_retention")
    const freshID = SessionSchema.ID.make("ses_fresh_retention")
    const directory = AbsolutePath.make(tmp.path)
    const makeDb = EffectDrizzleSqlite.makeWithDefaults()

    const program = Effect.gen(function* () {
      const db = yield* makeDb
      yield* db.run("PRAGMA foreign_keys = ON")
      yield* DatabaseMigration.apply(db)
      yield* db
        .insert(ProjectTable)
        .values({ id: projectID, worktree: directory, sandboxes: [], time_created: old, time_updated: old })
        .run()
      for (const [id, touched] of [
        [oldID, old],
        [freshID, now],
      ] as const) {
        yield* db
          .insert(SessionTable)
          .values({
            id,
            project_id: projectID,
            slug: id,
            directory,
            title: "Retention probe",
            version: "test",
            time_created: touched,
            time_updated: touched,
          })
          .run()
      }
      yield* db.insert(EventSequenceTable).values({ aggregate_id: oldID, seq: 1 }).run()
      yield* db
        .insert(EventTable)
        .values({
          id: EventV2.ID.make("evt_old_retention"),
          aggregate_id: oldID,
          seq: 1,
          type: "session.created",
          data: {},
        })
        .run()
      yield* db.run(
        `INSERT INTO message (id, session_id, time_created, time_updated, data)
         VALUES ('msg_old_retention', '${oldID}', ${old}, ${old}, '{}')`,
      )
      yield* db.run(
        `INSERT INTO part (id, message_id, session_id, time_created, time_updated, data)
         VALUES ('prt_old_retention', 'msg_old_retention', '${oldID}', ${old}, ${old}, '{}')`,
      )

      const pruned = yield* pruneOldSessions({ db, days: 90, now })

      const sessions = yield* db.select().from(SessionTable).all()
      const events = yield* db.select().from(EventTable).all()
      const messages = yield* db.select().from(MessageTable).all()
      const parts = yield* db.select().from(PartTable).all()
      return { pruned, sessions, events, messages, parts }
    })

    const result = await Effect.runPromise(
      program.pipe(
        Effect.provide(SqliteClient.layer({ filename: path.join(tmp.path, "test.db") })),
        Effect.scoped,
      ),
    )

    expect(result.pruned).toBe(1)
    expect(result.sessions.map((s) => s.id)).toEqual([freshID])
    expect(result.events).toHaveLength(0)
    expect(result.messages).toHaveLength(0)
    expect(result.parts).toHaveLength(0)
  })

  test("does not prune sessions inside the window", async () => {
    await using tmp = await tmpdir()
    const now = Date.now()
    const makeDb = EffectDrizzleSqlite.makeWithDefaults()
    const program = Effect.gen(function* () {
      const db = yield* makeDb
      yield* db.run("PRAGMA foreign_keys = ON")
      yield* DatabaseMigration.apply(db)
      return yield* pruneOldSessions({ db, days: 90, now })
    })
    const pruned = await Effect.runPromise(
      program.pipe(
        Effect.provide(SqliteClient.layer({ filename: path.join(tmp.path, "empty.db") })),
        Effect.scoped,
      ),
    )
    expect(pruned).toBe(0)
  })
})
