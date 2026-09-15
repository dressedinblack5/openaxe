import { describe, expect, test } from "bun:test"
import { chmodSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Readable } from "node:stream"
import { Effect, Stream } from "effect"
import { codexExec } from "@/runtime/codex/cli"
import { codexRuntime } from "@/runtime/codex"
import { LLMEvent } from "@opencode-ai/llm"
import type { Child } from "@/util/process"

function fakeChild(stdoutLines: string[], exitCode: number): Child {
  return {
    pid: 1234,
    stdin: null,
    stdout: Readable.from(stdoutLines),
    stderr: Readable.from([]),
    exitCode: null,
    signalCode: null,
    exited: Promise.resolve(exitCode),
    kill: () => {},
  }
}

const collect = (stream: Stream.Stream<LLMEvent, never>) =>
  Effect.runPromise(Effect.scoped(Stream.runCollect(stream)))

describe("codexExec", () => {
  test("spawn failure emits a providerError", async () => {
    const stream = codexExec({
      cwd: ".",
      prompt: "hi",
      spawner: () => ({ spawnError: new Error("ENOENT") }) as unknown as Child,
    })
    const events = await collect(stream)
    expect(events.some((e) => LLMEvent.is.providerError(e))).toBe(true)
  })

  test("streams translated frames then a terminal finish on exit 0", async () => {
    const lines = [
      '{"type":"agent_message","payload":{"message":{"content":[{"type":"text","text":"hello"}]}}}\n',
      '{"type":"session_meta","payload":{}}\n',
    ]
    const stream = codexExec({
      cwd: ".",
      prompt: "hi",
      spawner: () => fakeChild(lines, 0),
    })
    const events = await collect(stream)
    expect(events.some((e) => LLMEvent.is.textDelta(e))).toBe(true)
    expect(events.some((e) => LLMEvent.is.finish(e))).toBe(true)
  })

  test("passes a text-only prompt exactly once", async () => {
    let command: string[] = []
    const stream = codexExec({
      cwd: ".",
      prompt: "describe this",
      spawner: (cmd) => {
        command = cmd
        return fakeChild([], 0)
      },
    })
    await collect(stream)
    expect(command).toEqual(["codex", "exec", "--json", "--skip-git-repo-check", "--cd", ".", "--sandbox", "workspace-write", "describe this"])
    expect(command.filter((arg) => arg === "describe this")).toHaveLength(1)
  })

  test("passes a prompt before a single image", async () => {
    let command: string[] = []
    const stream = codexExec({
      cwd: ".",
      prompt: "describe this",
      images: ["/tmp/image with spaces.png"],
      spawner: (cmd) => {
        command = cmd
        return fakeChild([], 0)
      },
    })
    await collect(stream)
    expect(command).toEqual([
      "codex",
      "exec",
      "--json",
      "--skip-git-repo-check",
      "--cd",
      ".",
      "--sandbox",
      "workspace-write",
      "describe this",
      "--image",
      "/tmp/image with spaces.png",
    ])
  })

  test("passes a prompt once before every image", async () => {
    let command: string[] = []
    const stream = codexExec({
      cwd: ".",
      prompt: "describe this",
      images: ["/tmp/one.png", "/tmp/two.jpg"],
      spawner: (cmd) => {
        command = cmd
        return fakeChild([], 0)
      },
    })
    await collect(stream)
    expect(command).toEqual([
      "codex",
      "exec",
      "--json",
      "--skip-git-repo-check",
      "--cd",
      ".",
      "--sandbox",
      "workspace-write",
      "describe this",
      "--image",
      "/tmp/one.png",
      "--image",
      "/tmp/two.jpg",
    ])
  })

  test("uses a neutral prompt for an image-only message", async () => {
    let command: string[] = []
    const stream = codexExec({
      cwd: ".",
      prompt: "",
      images: ["/tmp/one.png"],
      spawner: (cmd) => {
        command = cmd
        return fakeChild([], 0)
      },
    })
    await collect(stream)
    expect(command).toEqual([
      "codex",
      "exec",
      "--json",
      "--skip-git-repo-check",
      "--cd",
      ".",
      "--sandbox",
      "workspace-write",
      "Describe the attached image.",
      "--image",
      "/tmp/one.png",
    ])
  })

  test("non-zero exit without output emits a providerError", async () => {
    const stream = codexExec({
      cwd: ".",
      prompt: "hi",
      spawner: () => fakeChild(["not-json\n"], 3),
    })
    const events = await collect(stream)
    expect(events.some((e) => LLMEvent.is.providerError(e))).toBe(true)
  })

  test("cancellation stops the child and emits finish other", async () => {
    const signal = new AbortController()
    signal.abort()
    let killed = 0
    const child = { ...fakeChild([], 0), kill: () => void (killed += 1) }
    const events = await collect(codexExec({ cwd: ".", prompt: "hi", signal: signal.signal, spawner: () => child }))
    const finish = events.find((event) => LLMEvent.is.finish(event)) as { reason?: string } | undefined
    expect(finish?.reason).toBe("other")
    expect(killed).toBe(1)
  })

  test("real failure fixture (item.completed error + turn.failed) emits providerError", async () => {
    const lines = [
      '{"type":"thread.started","payload":{}}\n',
      '{"type":"item.completed","item":{"type":"error","message":"usage limit"}}\n',
      '{"type":"turn.started","payload":{}}\n',
      '{"type":"error","payload":{"message":"boom"}}\n',
      '{"type":"turn.failed","payload":{"error":{"message":"turn failed"}}}\n',
    ]
    const stream = codexExec({ cwd: ".", prompt: "hi", spawner: () => fakeChild(lines, 1) })
    const events = await collect(stream)
    expect(events.some((e) => LLMEvent.is.providerError(e))).toBe(true)
  })

  test("resume passes the thread id via exec resume without --sandbox", async () => {
    let command: string[] = []
    const stream = codexExec({
      cwd: ".",
      prompt: "follow up",
      threadId: "0199a213-81c0-7800-8aa1-bbab2a035a53",
      spawner: (cmd) => {
        command = cmd
        return fakeChild([], 0)
      },
    })
    await collect(stream)
    expect(command).toEqual([
      "codex",
      "exec",
      "--json",
      "--skip-git-repo-check",
      "--cd",
      ".",
      "-c",
      "sandbox_mode=workspace-write",
      "resume",
      "0199a213-81c0-7800-8aa1-bbab2a035a53",
      "follow up",
    ])
    expect(command).not.toContain("--sandbox")
  })

  test("captures the thread id from thread.started", async () => {
    let seen: string | undefined
    const lines = ['{"type":"thread.started","thread_id":"abc-123"}\n']
    const stream = codexExec({
      cwd: ".",
      prompt: "hi",
      onThreadId: (id) => {
        seen = id
      },
      spawner: () => fakeChild(lines, 0),
    })
    await collect(stream)
    expect(seen).toBe("abc-123")
  })

  test("resume keeps every flag before resume and the prompt before images", async () => {
    let command: string[] = []
    const stream = codexExec({
      cwd: ".",
      prompt: "follow up",
      threadId: "tid-1",
      images: ["/tmp/a.png"],
      spawner: (cmd) => {
        command = cmd
        return fakeChild([], 0)
      },
    })
    await collect(stream)
    expect(command).toEqual([
      "codex",
      "exec",
      "--json",
      "--skip-git-repo-check",
      "--cd",
      ".",
      "-c",
      "sandbox_mode=workspace-write",
      "resume",
      "tid-1",
      "follow up",
      "--image",
      "/tmp/a.png",
    ])
    expect(command.indexOf("resume")).toBeLessThan(command.indexOf("tid-1"))
    expect(command.indexOf("tid-1")).toBeLessThan(command.indexOf("follow up"))
    expect(command.indexOf("follow up")).toBeLessThan(command.indexOf("--image"))
  })

  test("aborted signal emits finish other without waiting on child exit", async () => {
    const signal = new AbortController()
    signal.abort()
    // ponytail: never-resolving exit proves the abort check runs before the
    // child-exit wait (this would hang on the old order).
    const child = { ...fakeChild([], 0), exited: new Promise<number>(() => {}) }
    const events = await collect(codexExec({ cwd: ".", prompt: "hi", signal: signal.signal, spawner: () => child }))
    const finish = events.find((event) => LLMEvent.is.finish(event)) as { reason?: string } | undefined
    expect(finish?.reason).toBe("other")
  })

  test("abort after exit keeps the stop finish", async () => {
    const signal = new AbortController()
    const events = await collect(codexExec({ cwd: ".", prompt: "hi", signal: signal.signal, spawner: () => fakeChild([], 0) }))
    signal.abort()
    const finish = events.find((event) => LLMEvent.is.finish(event)) as { reason?: string } | undefined
    expect(finish?.reason).toBe("stop")
  })

  test("spawn failure names the errno code", async () => {
    const err = Object.assign(new Error("spawn codex ENOENT"), { code: "ENOENT", errno: -2 })
    const stream = codexExec({
      cwd: ".",
      prompt: "hi",
      spawner: () => {
        throw err
      },
    })
    const events = await collect(stream)
    const failure = events.find((e) => LLMEvent.is.providerError(e)) as { message?: string } | undefined
    expect(failure?.message).toContain("ENOENT")
    expect(failure?.message).toContain("errno -2")
  })

  test("concurrent streams keep separate translator counters", async () => {
    const lines = ['{"type":"agent_message","payload":{"message":{"content":"hi"}}}\n']
    const textId = (events: readonly LLMEvent[]) =>
      (events.find((e) => LLMEvent.is.textStart(e)) as { id?: string } | undefined)?.id
    const [a, b] = await Promise.all([
      collect(codexExec({ cwd: ".", prompt: "hi", spawner: () => fakeChild(lines, 0) })),
      collect(codexExec({ cwd: ".", prompt: "hi", spawner: () => fakeChild(lines, 0) })),
    ])
    // Per-stream translators: both start at codex-text-0 (a shared singleton
    // would hand the second stream codex-text-1).
    expect(textId([...a])).toBe("codex-text-0")
    expect(textId([...b])).toBe("codex-text-0")
  })
})

const FAIL_RESUME_SCRIPT = `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "codex-cli 0.154.0"
  exit 0
fi
echo "$@" >> "__FAKE_LOG__"
prev=""
resume_id=""
for a in "$@"; do
  if [ "$prev" = "resume" ]; then resume_id="$a"; fi
  prev="$a"
done
if [ "$resume_id" = "stale-thread" ]; then
  echo "error: no rollout found for session" >&2
  exit 1
fi
if [ -n "$resume_id" ]; then
  printf '{"type":"thread.started","thread_id":"%s"}\\n' "$resume_id"
  printf '%s\\n' '{"type":"agent_message","payload":{"message":{"content":[{"type":"text","text":"hi"}]}}}'
  exit 0
fi
n=0
if [ -f "__FAKE_STATE__" ]; then n=$(cat "__FAKE_STATE__"); fi
n=$((n + 1))
echo "$n" > "__FAKE_STATE__"
if [ "$n" = "1" ]; then id="stale-thread"; else id="fresh-1"; fi
printf '{"type":"thread.started","thread_id":"%s"}\\n' "$id"
printf '%s\\n' '{"type":"agent_message","payload":{"message":{"content":[{"type":"text","text":"hi"}]}}}'
exit 0
`

const ECHO_RESUME_SCRIPT = `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "codex-cli 0.154.0"
  exit 0
fi
echo "$@" >> "__FAKE_LOG__"
id="t-concurrent"
prev=""
for a in "$@"; do
  if [ "$prev" = "resume" ]; then id="$a"; fi
  prev="$a"
done
printf '{"type":"thread.started","thread_id":"%s"}\\n' "$id"
printf '%s\\n' '{"type":"agent_message","payload":{"message":{"content":[{"type":"text","text":"hi"}]}}}'
exit 0
`

const AUTH_FAIL_SCRIPT = `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "codex-cli 0.154.0"
  exit 0
fi
echo "$@" >> "__FAKE_LOG__"
prev=""
resume_id=""
for a in "$@"; do
  if [ "$prev" = "resume" ]; then resume_id="$a"; fi
  prev="$a"
done
if [ -n "$resume_id" ]; then
  echo "error: Not logged in. Run codex login to authenticate." >&2
  exit 1
fi
printf '{"type":"thread.started","thread_id":"t-auth"}\\n'
printf '%s\\n' '{"type":"agent_message","payload":{"message":{"content":[{"type":"text","text":"hi"}]}}}'
exit 0
`

async function withFakeCodex(script: string, fn: (log: string) => Promise<void>): Promise<void> {
  const dir = path.join(tmpdir(), `fake-codex-${crypto.randomUUID()}`)
  const bin = path.join(dir, "codex")
  const log = path.join(dir, "argv.log")
  const state = path.join(dir, "state")
  // ponytail: Bun.spawn does not propagate runtime process.env mutations to
  // children, so fake state paths are baked into the script text instead.
  await Bun.write(bin, script.replaceAll("__FAKE_LOG__", log).replaceAll("__FAKE_STATE__", state))
  chmodSync(bin, 0o755)
  // ponytail: absolute-path candidates only resolve when complete — the fake
  // needs its companion sibling or a real managed install wins resolution.
  await Bun.write(path.join(dir, "codex-code-mode-host"), "#!/bin/sh\nexit 0\n")
  chmodSync(path.join(dir, "codex-code-mode-host"), 0o755)
  const prevBin = process.env.CODEX_BIN
  process.env.CODEX_BIN = bin
  try {
    await fn(log)
  } finally {
    if (prevBin === undefined) delete process.env.CODEX_BIN
    else process.env.CODEX_BIN = prevBin
  }
}

function captureLogs() {
  const lines: string[] = []
  const origLog = console.log
  const origWarn = console.warn
  const origError = console.error
  const push = (...args: unknown[]) => {
    lines.push(args.map((a) => String(a)).join(" "))
  }
  console.log = push
  console.warn = push
  console.error = push
  return {
    lines,
    restore: () => {
      console.log = origLog
      console.warn = origWarn
      console.error = origError
    },
  }
}

describe("codexRuntime resume hardening", () => {
  // ponytail: withFakeCodex writes a shebang binary, not executable on Windows.
  if (process.platform === "win32") return
  test("failed resume starts fresh with a user-visible notice", async () => {
    await withFakeCodex(FAIL_RESUME_SCRIPT, async () => {
      const sessionId = crypto.randomUUID()
      const input = { model: "runtime:codex:gpt-5.4", prompt: "hi", cwd: tmpdir(), sessionId, attachments: [] as const }
      const first = await collect(codexRuntime.stream({ ...input, attachments: [] }))
      expect(first.some((e) => LLMEvent.is.finish(e))).toBe(true)
      const second = await collect(codexRuntime.stream({ ...input, attachments: [] }))
      const notice = second.find((e) => LLMEvent.is.providerError(e)) as { message?: string } | undefined
      expect(notice?.message).toMatch(/Previous Codex thread stale-thread unavailable.*started a new thread/)
      expect(second.some((e) => LLMEvent.is.finish(e))).toBe(true)
      const third = await collect(codexRuntime.stream({ ...input, attachments: [] }))
      expect(third.some((e) => LLMEvent.is.providerError(e))).toBe(false)
    })
  })

  test("genuine startup errors propagate with their real message and no retry", async () => {
    await withFakeCodex(AUTH_FAIL_SCRIPT, async (log) => {
      const sessionId = crypto.randomUUID()
      const input = { model: "runtime:codex:gpt-5.4", prompt: "hi", cwd: tmpdir(), sessionId, attachments: [] as const }
      const first = await collect(codexRuntime.stream({ ...input, attachments: [] }))
      expect(first.some((e) => LLMEvent.is.finish(e))).toBe(true)
      const second = await collect(codexRuntime.stream({ ...input, attachments: [] }))
      const messages = [...second].map((e) => (e as { message?: string }).message ?? "")
      expect(messages.some((m) => m.includes("Not logged in"))).toBe(true)
      expect(messages.some((m) => m.includes("started a new thread"))).toBe(false)
      const lines = readFileSync(log, "utf8").trim().split("\n")
      expect(lines).toHaveLength(2)
      expect(lines.filter((l) => l.includes("resume"))).toHaveLength(1)
    })
  })

  test("concurrent streams for one session do not share a resume id", async () => {
    await withFakeCodex(ECHO_RESUME_SCRIPT, async (log) => {
      const sessionId = crypto.randomUUID()
      const input = { model: "runtime:codex:gpt-5.4", prompt: "hi", cwd: tmpdir(), sessionId, attachments: [] as const }
      const [a, b] = await Promise.all([
        collect(codexRuntime.stream({ ...input, attachments: [] })),
        collect(codexRuntime.stream({ ...input, attachments: [] })),
      ])
      expect(a.some((e) => LLMEvent.is.finish(e))).toBe(true)
      expect(b.some((e) => LLMEvent.is.finish(e))).toBe(true)
      const lines = readFileSync(log, "utf8").trim().split("\n")
      expect(lines).toHaveLength(2)
      expect(lines.filter((l) => l.includes("resume"))).toHaveLength(1)
    })
  })

  test("skipped attachments produce a warning naming the dropped file", async () => {
    await withFakeCodex(ECHO_RESUME_SCRIPT, async () => {
      const { lines, restore } = captureLogs()
      try {
        const events = await collect(
          codexRuntime.stream({
            model: "runtime:codex:gpt-5.4",
            prompt: "hi",
            cwd: tmpdir(),
            sessionId: crypto.randomUUID(),
            attachments: [{ data: "aGVsbG8=", mime: "text/plain", filename: "notes.txt" }],
          }),
        )
        expect(events.some((e) => LLMEvent.is.finish(e))).toBe(true)
      } finally {
        restore()
      }
      expect(lines.some((l) => l.includes("notes.txt") && l.includes("text/plain"))).toBe(true)
    })
  })
})
