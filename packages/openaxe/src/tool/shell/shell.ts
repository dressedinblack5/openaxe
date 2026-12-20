import path from "path"
import { Duration, Effect, Schema } from "effect"
import { ChildProcess } from "effect/unstable/process"
import { InstanceState } from "@/effect/instance-state"
import { AppProcess } from "@opencode-ai/core/process"
import type { Context } from "../tool"
import { define } from "../tool"
import DESCRIPTION from "./shell.txt"

const DEFAULT_TIMEOUT_MS = 120_000
const MAX_TIMEOUT_MS = 600_000
const MAX_CAPTURE_BYTES = 1024 * 1024

// Only elevated commands at the head are auto-wrapped. Matching sudo/doas
// anywhere in the string would wrap file writes and heredocs that merely
// mention them, and a failed pkexec after a shell `>` redirect truncates the
// target file. Compound commands (`cd x && sudo y`) stay unwrapped; pass
// usePkexec explicitly for those.
const SUDO_PATTERNS = [/^sudo\s/, /^pkexec\s/, /^doas\s/]

export function needsPkexec(command: string): boolean {
  if (process.platform === "win32") return false
  return SUDO_PATTERNS.some((pattern) => pattern.test(command.trimStart()))
}

export function wrapWithPkexec(command: string): string {
  const trimmed = command.trimStart()
  // If already pkexec, don't double-wrap
  if (trimmed.startsWith("pkexec ")) return trimmed
  if (trimmed.startsWith("sudo ") || trimmed.startsWith("doas ")) return `pkexec ${trimmed.slice(5)}`
  return `pkexec ${trimmed}`
}

export function canAutoPkexec() {
  if (process.platform === "win32") return false
  if (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) return false
  return Bun.which("pkexec") !== null
}

export const Parameters = Schema.Struct({
  command: Schema.String.annotate({ description: "Shell command string to execute" }),
  workdir: Schema.optional(Schema.String).annotate({
    description: "Working directory. Defaults to the active project directory; relative paths resolve from there.",
  }),
  timeout: Schema.optional(Schema.Number).annotate({
    description: `Timeout in milliseconds. Defaults to ${DEFAULT_TIMEOUT_MS} and may not exceed ${MAX_TIMEOUT_MS}.`,
  }),
  shell: Schema.optional(Schema.String).annotate({
    description:
      "Shell binary to use. Defaults to /bin/sh on POSIX and cmd.exe on Windows. Examples: /bin/bash, /bin/zsh, pwsh.exe",
  }),
  stdin: Schema.optional(Schema.String).annotate({
    description: "Optional input to pipe to the command's stdin.",
  }),
  env: Schema.optional(Schema.Record(Schema.String, Schema.String)).annotate({
    description:
      "Environment variables to set for the command. Merged into the current process environment when provided.",
  }),
  usePkexec: Schema.optional(Schema.Boolean).annotate({
    description: "Force use of pkexec for GUI password prompt (auto-detected for sudo commands)",
  }),
})

export const ShellTool = define(
  "bash",
  Effect.gen(function* () {
    const appProcess = yield* AppProcess.Service

    return {
      description: DESCRIPTION,
      parameters: Parameters,
      execute: (
        params: {
          command: string
          workdir?: string
          timeout?: number
          shell?: string
          stdin?: string
          env?: Record<string, string>
          usePkexec?: boolean
        },
        ctx: Context,
      ) =>
        Effect.gen(function* () {
          const ins = yield* InstanceState.context
          const cwd = params.workdir
            ? path.isAbsolute(params.workdir)
              ? params.workdir
              : path.join(ins.directory, params.workdir)
            : ins.directory

          // Auto-detect pkexec need or use explicit flag
          const shouldUsePkexec = params.usePkexec ?? (canAutoPkexec() && needsPkexec(params.command))
          const finalCommand = shouldUsePkexec ? wrapWithPkexec(params.command) : params.command

          yield* ctx.ask({
            permission: "bash",
            patterns: [params.command],
            always: ["*"],
            metadata: { command: params.command, cwd, pkexec: shouldUsePkexec },
          })

          const command = ChildProcess.make(finalCommand, [], {
            cwd,
            shell: params.shell ?? (process.platform === "win32" ? (process.env.COMSPEC ?? "cmd.exe") : "/bin/sh"),
            stdin: "ignore",
            detached: process.platform !== "win32",
            forceKillAfter: Duration.seconds(3),
            ...(params.env ? { env: params.env, extendEnv: true } : {}),
          })

          const timeout = params.timeout ?? DEFAULT_TIMEOUT_MS
          const result = yield* appProcess
            .run(command, {
              timeout: Duration.millis(timeout),
              maxOutputBytes: MAX_CAPTURE_BYTES,
              maxErrorBytes: MAX_CAPTURE_BYTES,
              ...(params.stdin ? { stdin: params.stdin } : {}),
            })
            .pipe(
              Effect.catchTag("AppProcessError", (error) =>
                error.cause instanceof Error && error.cause.message === "Timed out" ? Effect.void : Effect.fail(error),
              ),
            )

          if (!result) {
            return {
              title: params.command,
              metadata: { timedOut: true, exitCode: -1, truncated: false, pkexec: shouldUsePkexec },
              output: `Command exceeded timeout of ${timeout} ms. Retry with a larger timeout if the command is expected to take longer.`,
            }
          }

          const stdout = result.stdout.toString("utf8")
          const stderr = result.stderr.toString("utf8")
          const compact =
            stdout && stderr
              ? `${stdout}\n\nstderr:\n${stderr}`
              : stderr
                ? `stderr:\n${stderr}`
                : stdout || "(no output)"
          const truncationNotice =
            result.stdoutTruncated && result.stderrTruncated
              ? "\n\n[stdout and stderr capture truncated at the in-memory safety limit]"
              : result.stdoutTruncated
                ? "\n\n[stdout capture truncated at the in-memory safety limit]"
                : result.stderrTruncated
                  ? "\n\n[stderr capture truncated at the in-memory safety limit]"
                  : ""

          return {
            title: params.command,
            metadata: {
              timedOut: false,
              exitCode: result.exitCode,
              truncated: result.stdoutTruncated || result.stderrTruncated,
              pkexec: shouldUsePkexec,
            },
            output: `${compact}${truncationNotice}\n\nCommand exited with code ${result.exitCode}.`,
          }
        }).pipe(Effect.orDie),
    }
  }),
)

export * as Shell from "./shell"
