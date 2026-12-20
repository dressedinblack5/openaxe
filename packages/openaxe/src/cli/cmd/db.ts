import type { Argv } from "yargs"
import { spawn } from "child_process"
import { existsSync, rmSync } from "node:fs"
import { join } from "node:path"
import { Database } from "@opencode-ai/core/database/database"
import { Flag } from "@opencode-ai/core/flag/flag"
import { Global } from "@opencode-ai/core/global"
import { Effect } from "effect"
import { sql } from "drizzle-orm"
import { effectCmd } from "../effect-cmd"

function formatBytes(size: number) {
  if (size < 1024) return `${size} B`
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`
  if (size < 1024 * 1024 * 1024) return `${(size / (1024 * 1024)).toFixed(1)} MB`
  return `${(size / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

const QueryCommand = effectCmd({
  command: "$0 [query]",
  describe: "open an interactive sqlite3 shell or run a query",
  instance: false,
  builder: (yargs: Argv) => {
    return yargs
      .positional("query", {
        type: "string",
        describe: "SQL query to execute",
      })
      .option("format", {
        type: "string",
        choices: ["json", "tsv"],
        default: "tsv",
        describe: "Output format",
      })
  },
  handler: Effect.fn("Cli.db.query")(function* (args: { query?: string; format: string }) {
    const query = args.query
    if (query) {
      const { db } = yield* Database.Service
      const result = yield* db.all<Record<string, unknown>>(sql.raw(query)).pipe(Effect.orDie)
      if (args.format === "json") console.log(JSON.stringify(result, null, 2))
      else if (result.length > 0) {
        const keys = Object.keys(result[0])
        console.log(keys.join("\t"))
        for (const row of result) console.log(keys.map((key) => row[key]).join("\t"))
      }
      return
    }
    const child = spawn("sqlite3", [Database.path()], {
      stdio: "inherit",
    })
    yield* Effect.promise(() => new Promise((resolve) => child.on("close", resolve)))
  }),
})

const CleanCommand = effectCmd({
  command: "clean",
  describe: "list legacy per-channel databases; pass --force to delete them",
  instance: false,
  builder: (yargs: Argv) =>
    yargs.option("force", {
      type: "boolean",
      default: false,
      describe: "actually delete the listed files (default: list only)",
    }),
  handler: Effect.fn("Cli.db.clean")(function* (args: { force: boolean }) {
    if (Flag.OPENCODE_DB) {
      console.log("OPENCODE_DB is set — refusing to clean a custom database directory.")
      return
    }
    const dir = Global.Path.data
    const files = Database.legacyDbFiles(dir)
    if (files.length === 0) {
      console.log("No legacy databases found.")
      return
    }
    const total = files.reduce((sum, file) => sum + file.size, 0)
    for (const file of files) {
      console.log(`${file.name}\t${formatBytes(file.size)}\t${new Date(file.mtime).toISOString()}`)
    }
    if (!args.force) {
      console.log(`\n${files.length} legacy databases (${formatBytes(total)}). Re-run with --force to delete.`)
      return
    }
    for (const file of files) {
      for (const suffix of ["", "-wal", "-shm"]) {
        const target = join(dir, file.name + suffix)
        if (existsSync(target)) rmSync(target, { force: true })
      }
    }
    console.log(`Deleted ${files.length} legacy databases (${formatBytes(total)}).`)
  }),
})

const PathCommand = effectCmd({
  command: "path",
  describe: "print the database path",
  instance: false,
  handler: Effect.fn("Cli.db.path")(function* () {
    console.log(Database.path())
  }),
})

export const DbCommand = effectCmd({
  command: "db",
  describe: "database tools",
  instance: false,
  builder: (yargs: Argv) => {
    return yargs.command(QueryCommand).command(PathCommand).command(CleanCommand).demandCommand()
  },
  handler: Effect.fn("Cli.db")(function* () {}),
})
