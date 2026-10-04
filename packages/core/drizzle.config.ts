import { homedir } from "node:os"
import path from "node:path"
import { defineConfig } from "drizzle-kit"

const dataHome = process.env["XDG_DATA_HOME"] ?? path.join(homedir(), ".local", "share")

export default defineConfig({
  dialect: "sqlite",
  schema: ["./src/**/*.sql.ts", "./src/**/sql.ts"],
  out: "./migration",
  dbCredentials: {
    url: path.join(dataHome, "opencode", "opencode.db"),
  },
})
