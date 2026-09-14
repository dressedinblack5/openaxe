import { describe, expect, test } from "bun:test"
import { Readable } from "node:stream"
import { Effect, Stream } from "effect"
import { codexExec } from "@/runtime/codex/cli"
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

  test("cancellation stops the child and emits finish unknown", async () => {
    const signal = new AbortController()
    signal.abort()
    let killed = 0
    const child = { ...fakeChild([], 0), kill: () => void (killed += 1) }
    const events = await collect(codexExec({ cwd: ".", prompt: "hi", signal: signal.signal, spawner: () => child }))
    const finish = events.find((event) => LLMEvent.is.finish(event)) as { reason?: string } | undefined
    expect(finish?.reason).toBe("unknown")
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
})
