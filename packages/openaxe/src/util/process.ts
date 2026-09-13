import { existsSync } from "node:fs"
import { Readable, Writable } from "node:stream"
import { buffer } from "node:stream/consumers"
import { ReadableStream as WebReadableStream } from "stream/web"
import { errorMessage } from "./error"

export type Stdio = "inherit" | "pipe" | "ignore" | number
export type Shell = boolean | string

export interface Options {
  cwd?: string
  env?: NodeJS.ProcessEnv | null
  stdin?: Stdio
  stdout?: Stdio
  stderr?: Stdio
  shell?: Shell
  abort?: AbortSignal
  kill?: NodeJS.Signals | number
  timeout?: number
}

export interface RunOptions extends Omit<Options, "stdout" | "stderr"> {
  nothrow?: boolean
}

export interface Result {
  code: number
  stdout: Buffer
  stderr: Buffer
}

export interface TextResult extends Result {
  text: string
}

export class RunFailedError extends Error {
  readonly cmd: string[]
  readonly code: number
  readonly stdout: Buffer
  readonly stderr: Buffer

  constructor(cmd: string[], code: number, stdout: Buffer, stderr: Buffer) {
    const text = stderr.toString().trim()
    super(
      text
        ? `Command failed with code ${code}: ${cmd.join(" ")}\n${text}`
        : `Command failed with code ${code}: ${cmd.join(" ")}`,
    )
    this.name = "ProcessRunFailedError"
    this.cmd = [...cmd]
    this.code = code
    this.stdout = stdout
    this.stderr = stderr
  }
}

// ponytail: wraps Bun.Subprocess with Node.js-compatible streams (Readable/Writable)
// so existing code using .stdin.write(), .stdout.on("data", ...) continues working.
export interface Child {
  readonly pid: number
  readonly stdin: Writable | null
  readonly stdout: Readable | null
  readonly stderr: Readable | null
  readonly exitCode: number | null
  readonly signalCode: NodeJS.Signals | null
  readonly exited: Promise<number>
  kill(signal?: NodeJS.Signals | number): void
}

// Bun's FileSink is not a Node.js Writable — it lacks .on(), .once(), .removeListener() etc.
// that vscode-jsonrpc's stream adapters require. Wrapping it gives a compatible Writable.
function writableFromFileSink(fs: { write(chunk: unknown): number | Promise<number>; end(): void }): Writable {
  return new Writable({
    write(chunk: unknown, _encoding: BufferEncoding, callback: (error?: Error | null) => void) {
      try {
        const result = fs.write(chunk)
        if (result instanceof Promise) result.then(() => callback()).catch(callback)
        else callback()
      } catch (err) {
        callback(err as Error)
      }
    },
    final(callback: (error?: Error | null) => void) {
      try {
        fs.end()
        callback()
      } catch (err) {
        callback(err as Error)
      }
    },
  })
}

export function spawn(cmd: string[], opts: Options = {}): Child {
  if (cmd.length === 0) throw new Error("Command is required")
  opts.abort?.throwIfAborted()

  // ponytail: on Windows, .cmd/.bat files are wrapped in cmd.exe. Since cmd.exe
  // always exists, Bun.spawn won't throw ENOENT for missing scripts. Pre-check.
  if (process.platform === "win32" && cmd.length > 0 && /\.(?:cmd|bat)$/i.test(cmd[0]) && !existsSync(cmd[0])) {
    const err = new Error(`ENOENT: ${cmd[0]}`)
    ;(err as NodeJS.ErrnoException).code = "ENOENT"
    const exited = Promise.reject(err)
    void exited.catch(() => undefined)
    return {
      get pid() {
        return 0
      },
      stdin: null,
      stdout: null,
      stderr: null,
      get exitCode() {
        return null
      },
      get signalCode() {
        return null
      },
      exited,
      kill() {},
    }
  }

  let bunProc: ReturnType<typeof Bun.spawn> | undefined
  let spawnError: Error | undefined

  try {
    // Bun.spawn ignores the `shell` option, so when a shell is requested we
    // rewrite the command array to [shellBin, "-c", cmdStr] explicitly.
    let spawnCmd: string[]
    if (opts.shell) {
      const shellBin =
        typeof opts.shell === "string"
          ? opts.shell
          : process.platform === "win32"
            ? (process.env.COMSPEC ?? "cmd.exe")
            : "sh"
      spawnCmd = process.platform === "win32" ? [shellBin, "/c", cmd.join(" ")] : [shellBin, "-c", cmd.join(" ")]
    } else if (process.platform === "win32" && cmd.length > 0 && /\.(?:cmd|bat)$/i.test(cmd[0])) {
      // .cmd/.bat files need cmd.exe. Pass args as separate elements without
      // /s (which strips outer quotes and breaks paths with spaces) and
      // without pre-quoting (Bun's Windows arg processing handles it).
      spawnCmd = [process.env.COMSPEC ?? "cmd.exe", "/d", "/c", ...cmd]
    } else {
      spawnCmd = cmd
    }
    bunProc = Bun.spawn(spawnCmd, {
      cwd: opts.cwd,
      env: opts.env === null ? {} : opts.env ? { ...process.env, ...opts.env } : undefined,
      stdio: [opts.stdin ?? "ignore", opts.stdout ?? "ignore", opts.stderr ?? "ignore"],
    })
  } catch (err) {
    spawnError = err as Error
  }

  let closed = false
  let timer: ReturnType<typeof setTimeout> | undefined

  const abort = () => {
    if (closed) return
    if (bunProc && (bunProc.exitCode !== null || bunProc.signalCode !== null)) return
    closed = true
    bunProc?.kill(opts.kill ?? "SIGTERM")
    const ms = opts.timeout ?? 5_000
    if (ms <= 0) return
    timer = setTimeout(() => bunProc?.kill("SIGKILL"), ms)
  }

  const exited = (async () => {
    if (spawnError) throw spawnError
    if (!bunProc) throw new Error("Process not spawned")
    const code = await bunProc.exited
    opts.abort?.removeEventListener("abort", abort)
    if (timer) clearTimeout(timer)
    return code
  })()

  void exited.catch(() => undefined)

  if (opts.abort) {
    opts.abort.addEventListener("abort", abort, { once: true })
    if (opts.abort.aborted) abort()
  }

  // ponytail: stdin may be FileSink (Bun) which has .write()/.end() but lacks .on()
  // needed by vscode-jsonrpc's StreamMessageWriter. Wrap in a real Node Writable.
  const stdin =
    bunProc && bunProc.stdin && typeof bunProc.stdin === "object"
      ? "getWriter" in bunProc.stdin
        ? Writable.fromWeb(bunProc.stdin as unknown as WritableStream)
        : writableFromFileSink(bunProc.stdin)
      : null
  return {
    get pid() {
      return bunProc?.pid ?? 0
    },
    stdin,
    stdout: bunProc?.stdout ? Readable.fromWeb(bunProc.stdout as unknown as WebReadableStream) : null,
    stderr: bunProc?.stderr ? Readable.fromWeb(bunProc.stderr as unknown as WebReadableStream) : null,
    get exitCode() {
      return bunProc?.exitCode ?? null
    },
    get signalCode() {
      return bunProc?.signalCode ?? null
    },
    exited,
    kill(signal) {
      bunProc?.kill(signal)
    },
  }
}

export async function run(cmd: string[], opts: RunOptions = {}): Promise<Result> {
  const proc = spawn(cmd, {
    cwd: opts.cwd,
    env: opts.env,
    stdin: opts.stdin,
    shell: opts.shell,
    abort: opts.abort,
    kill: opts.kill,
    timeout: opts.timeout,
    stdout: "pipe",
    stderr: "pipe",
  })

  if (!proc.stdout || !proc.stderr) {
    // ponytail: spawn failure (e.g. missing binary on Windows) leaves
    // stdout/stderr null — nothrow callers expect a code-1 result, not a
    // synchronous throw that bypasses the Promise.all catch below.
    const err = new Error("Process output not available")
    if (opts.nothrow) {
      return { code: 1, stdout: Buffer.alloc(0), stderr: Buffer.from(errorMessage(err)) }
    }
    throw err
  }

  const out = await Promise.all([proc.exited, buffer(proc.stdout), buffer(proc.stderr)])
    .then(([code, stdout, stderr]) => ({
      code,
      stdout,
      stderr,
    }))
    .catch((err: unknown) => {
      if (!opts.nothrow) throw err
      return {
        code: 1,
        stdout: Buffer.alloc(0),
        stderr: Buffer.from(errorMessage(err)),
      }
    })
  if (out.code === 0 || opts.nothrow) return out
  throw new RunFailedError(cmd, out.code, out.stdout, out.stderr)
}

// Duplicated in `packages/sdk/js/src/process.ts` because the SDK cannot import
// `opencode` without creating a cycle. Keep both copies in sync.
export async function stop(proc: Child) {
  // On Windows, always attempt tree-kill first while pid is still known.
  // The previous early-return on exitCode !== null left cmd.exe-wrapper
  // children (codex/claude sandbox) orphaned after the top process was
  // SIGTERM'd by the AbortSignal handler.
  if (process.platform === "win32" && proc.pid) {
    const out = await run(["taskkill", "/pid", String(proc.pid), "/T", "/F"], {
      nothrow: true,
    })
    if (out.code === 0) return
    // taskkill may fail if the pid is already gone — still try direct kill
    // as fallback for the remaining edge case.
    if (proc.exitCode === null && proc.signalCode === null) proc.kill()
    return
  }

  if (proc.exitCode !== null || proc.signalCode !== null) return
  if (!proc.pid) return
  proc.kill()
}

export async function text(cmd: string[], opts: RunOptions = {}): Promise<TextResult> {
  const out = await run(cmd, opts)
  return {
    ...out,
    text: out.stdout.toString(),
  }
}

export async function lines(cmd: string[], opts: RunOptions = {}): Promise<string[]> {
  return (await text(cmd, opts)).text.split(/\r?\n/).filter(Boolean)
}

export * as Process from "./process"
