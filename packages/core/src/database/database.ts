export * as Database from "./database"

import { EffectDrizzleSqlite } from "@opencode-ai/effect-drizzle-sqlite"
import { layer as sqliteLayer } from "#sqlite"
import { Context, Effect, Layer, Scope } from "effect"
import { Global } from "../global"
import { Flag } from "../flag/flag"
import { existsSync, readdirSync, renameSync, statSync } from "node:fs"
import { isAbsolute, join } from "node:path"
import { DatabaseMigration } from "./migration"
import { LayerNode } from "../effect/layer-node"
import { pruneOldSessions, retentionDays } from "./retention"

const makeDatabase = EffectDrizzleSqlite.makeWithDefaults()
export type DatabaseShape = Effect.Success<typeof makeDatabase>

export interface Interface {
  db: DatabaseShape
}

export class Service extends Context.Service<Service, Interface>()("@opencode/v2/storage/Database") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const db = yield* makeDatabase

    yield* Effect.all(
      [
        db.run("PRAGMA journal_mode = WAL"),
        db.run("PRAGMA synchronous = NORMAL"),
        db.run("PRAGMA busy_timeout = 5000"),
        db.run("PRAGMA cache_size = -64000"),
        db.run("PRAGMA foreign_keys = ON"),
        db.run("PRAGMA wal_checkpoint(PASSIVE)"),
      ],
      { concurrency: "unbounded" },
    )
    yield* DatabaseMigration.apply(db)

    const days = retentionDays()
    if (days !== undefined) {
      const scope = yield* Scope.Scope
      yield* pruneOldSessions({ db, days }).pipe(
        Effect.tap((count) =>
          count > 0 ? Effect.logInfo("pruned old sessions", { count, days }) : Effect.void,
        ),
        Effect.catchCause((cause) => Effect.logWarning("db retention failed", { cause })),
        Effect.forkIn(scope, { startImmediately: true }),
      )
    }

    return { db }
  }).pipe(Effect.orDie),
)

export function layerFromPath(filename: string) {
  return layer.pipe(Layer.provide(sqliteLayer({ filename })))
}

export function path() {
  if (Flag.OPENCODE_DB) {
    if (Flag.OPENCODE_DB === ":memory:" || isAbsolute(Flag.OPENCODE_DB)) return Flag.OPENCODE_DB
    return join(Global.Path.data, Flag.OPENCODE_DB)
  }
  migrateLegacyDb(Global.Path.data)
  return join(Global.Path.data, "openaxe.db")
}

// ponytail: legacy DBs were per-channel (opencode.db, opencode-<branch>.db);
// unify on openaxe.db and rename the newest legacy file — never delete
// files, so user history survives the rename.
export interface LegacyDbFile {
  name: string
  size: number
  mtime: number
}

// Legacy per-channel databases, newest first; shared by startup migration and `db clean`.
export function legacyDbFiles(dataDir: string): LegacyDbFile[] {
  try {
    return readdirSync(dataDir)
      .filter((name) => /^opencode(-.+)?\.db$/.test(name))
      .flatMap((name) => {
        try {
          const stat = statSync(join(dataDir, name))
          return [{ name, size: stat.size, mtime: stat.mtimeMs }]
        } catch {
          return []
        }
      })
      .toSorted((a, b) => b.mtime - a.mtime)
  } catch {
    return []
  }
}

export function migrateLegacyDb(dataDir: string) {
  try {
    const canonical = join(dataDir, "openaxe.db")
    if (existsSync(canonical)) return
    const legacy = legacyDbFiles(dataDir)[0]
    if (!legacy) return
    for (const suffix of ["", "-wal", "-shm"]) {
      const from = join(dataDir, legacy.name + suffix)
      if (existsSync(from)) renameSync(from, join(dataDir, "openaxe.db" + suffix))
    }
    console.error(`[openaxe] migrated database ${legacy.name} -> openaxe.db`)
  } catch (error) {
    console.error(
      `[openaxe] database migration failed: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

export const defaultLayer = Layer.unwrap(
  Effect.gen(function* () {
    return layerFromPath(path())
  }),
).pipe(Layer.provide(Global.defaultLayer))

export const node = LayerNode.make(layerFromPath(path()), [])
