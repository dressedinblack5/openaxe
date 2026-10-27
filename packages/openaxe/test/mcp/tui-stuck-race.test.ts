import { describe, expect, mock, beforeEach } from "bun:test"
import { Deferred, Effect, Layer, Option } from "effect"
import type { ConfigV1 } from "@opencode-ai/core/v1/config/config"
import { testEffectShared, pollWithTimeout } from "../lib/effect"

// --- Mock infrastructure (pattern reused from lifecycle.test.ts) ---

interface MockClientState {
  capabilities: { tools?: object; prompts?: object; resources?: object }
  tools: Array<{ name: string; description?: string; inputSchema: object }>
  closed: boolean
  requestHandlers: Map<unknown, (...args: any[]) => Promise<any>>
  notificationHandlers: Map<unknown, (...args: any[]) => any>
}

const clientStates = new Map<string, MockClientState>()
let lastCreatedClientName: string | undefined

function getOrCreateClientState(name?: string): MockClientState {
  const key = name ?? "default"
  let state = clientStates.get(key)
  if (!state) {
    state = {
      capabilities: { tools: {}, prompts: {}, resources: {} },
      tools: [{ name: "test_tool", description: "A test tool", inputSchema: { type: "object", properties: {} } }],
      closed: false,
      requestHandlers: new Map(),
      notificationHandlers: new Map(),
    }
    clientStates.set(key, state)
  }
  return state
}

class MockStdioTransport {
  stderr: null = null
  pid = 12345
  // oxlint-disable-next-line no-useless-constructor
  constructor(_opts: any) {}
  async start() {}
  async close() {}
}

void mock.module("@modelcontextprotocol/sdk/client/stdio.js", () => ({
  StdioClientTransport: MockStdioTransport,
}))

void mock.module("@modelcontextprotocol/sdk/client/index.js", () => ({
  Client: class MockClient {
    _state!: MockClientState
    transport: any

    constructor(_info: any) {
      this._state = getOrCreateClientState(lastCreatedClientName)
    }

    async connect(transport: { start: () => Promise<void> }) {
      this.transport = transport
      await transport.start()
      this._state = getOrCreateClientState(lastCreatedClientName)
    }

    setRequestHandler(schema: unknown, handler: (...args: any[]) => Promise<any>) {
      this._state.requestHandlers.set(schema, handler)
    }

    setNotificationHandler(schema: unknown, handler: (...args: any[]) => any) {
      this._state?.notificationHandlers.set(schema, handler)
    }

    getServerCapabilities() {
      return this._state?.capabilities
    }

    getInstructions() {
      return undefined
    }

    async listTools() {
      return { tools: this._state?.tools ?? [] }
    }

    async request(
      request: { method: string; params?: { cursor?: string } },
      schema: { parse: (value: unknown) => unknown },
    ) {
      if (request.method === "tools/list") return schema.parse({ tools: this._state?.tools ?? [] })
      throw new Error(`unsupported request: ${request.method}`)
    }

    async close() {
      if (this._state) this._state.closed = true
    }
  },
}))

beforeEach(() => {
  clientStates.clear()
  lastCreatedClientName = undefined
})

// Import after mocks
const { MCP } = await import("../../src/mcp/index")
const { Plugin } = await import("../../src/plugin")
const { Config } = await import("../../src/config/config")
const { EventV2Bridge } = await import("../../src/event-v2-bridge")
const { McpAuth } = await import("../../src/mcp/auth")
const { CrossSpawnSpawner } = await import("@opencode-ai/core/cross-spawn-spawner")
const { FSUtil } = await import("@opencode-ai/core/fs-util")
import type { MCP as MCPNS } from "../../src/mcp/index"

// Gate standing in for the slow npm-phase plugin load (oh-my-openagent's MCP
// merge arrives via plugin.list()). The background refresh fiber blocks here,
// so the test controls exactly when the merge "lands" — no wall-clock racing.
const mergeGate = Effect.runSync(Deferred.make<void>())

const mockPluginLayer = Layer.mock(Plugin.Service)({
  listFast: () => Effect.succeed([]),
  list: () => Deferred.await(mergeGate).pipe(Effect.as([])),
  init: () => Effect.void,
})

// Same providers as MCP.defaultLayer, with only Plugin swapped for the mock.
const env = MCP.layer.pipe(
  Layer.provide(mockPluginLayer),
  Layer.provide(McpAuth.defaultLayer),
  Layer.provide(EventV2Bridge.defaultLayer),
  Layer.provide(Config.defaultLayer),
  Layer.provide(CrossSpawnSpawner.defaultLayer),
  Layer.provide(FSUtil.defaultLayer),
)

const it = testEffectShared(Layer.mergeAll(env, EventV2Bridge.defaultLayer, Config.defaultLayer))

const RACE_SERVERS = ["race-s1", "race-s2", "race-s3", "race-s4", "race-s5", "race-s6"]

function changedCount(seen: Array<string>, n: number) {
  return pollWithTimeout(
    Effect.gen(function* () {
      const count = seen.filter((type) => type === "mcp.tools.changed").length
      return count >= n ? count : undefined
    }),
    `expected ${n} mcp.tools.changed events`,
    "10 seconds",
  )
}

describe("mcp tui-stuck race", () => {
  it.instance(
    "late npm-phase merge notifies via ToolsChanged after an early settled status",
    () =>
      MCP.Service.use((mcp: MCPNS.Interface) =>
        Effect.gen(function* () {
          const started = Date.now()
          const events = yield* EventV2Bridge.Service
          const cfgSvc = yield* Config.Service
          const seen: Array<string> = []
          const unsubscribe = yield* events.listen((event) =>
            Effect.sync(() => {
              seen.push(event.type)
            }).pipe(Effect.asVoid),
          )

          // (a) TUI fetch#1 at t=0: serves snapshot S1 while the merge is in flight.
          // (github ships disabled from default config — same as lifecycle.test.ts.)
          const first = yield* mcp.status()
          const tFirst = Date.now()
          // testEffectShared shares the process memoMap, so other test files' servers can appear; assert ours only.
          expect(Object.keys(first)).toEqual(expect.arrayContaining(["github", "race-s1"]))
          expect(first["github"]).toEqual({ status: "disabled" })
          expect(first["race-s1"]).toEqual({ status: "connected" })
          // (b) Stuck-at-1 precondition: settled (nothing pending) while merge in flight.
          expect(Object.values(first).every((entry) => entry.status !== "pending")).toBe(true)
          expect(yield* Deferred.poll(mergeGate)).toEqual(Option.none())
          // Fresh connect notifies: fetch#1 connected race-s1 exactly once.
          expect(yield* changedCount(seen, 1)).toBe(1)

          // Late merge: npm-phase config() hook mutates live cfg.mcp 1→6 servers.
          const live = yield* cfgSvc.get()
          const extra: NonNullable<ConfigV1.Info["mcp"]> = {
            "race-s2": { type: "local", command: ["echo", "test"] },
            "race-s3": { type: "local", command: ["echo", "test"] },
            "race-s4": { type: "local", command: ["echo", "test"] },
            "race-s5": { type: "local", command: ["echo", "test"] },
            "race-s6": { type: "local", command: ["echo", "test"] },
          }
          live.mcp = { ...live.mcp, ...extra }
          const tMerged = Date.now()
          yield* Deferred.succeed(mergeGate, undefined)
          const tReleased = Date.now()

          // (c) A subsequent status() recovers to 6 connected, notifying per fresh connect.
          const recovered = yield* pollWithTimeout(
            Effect.gen(function* () {
              const current = yield* mcp.status()
              if (current["github"]?.status !== "disabled") return undefined
              if (!RACE_SERVERS.every((key) => current[key]?.status === "connected")) return undefined
              return current
            }),
            "merged MCP servers never reached all-connected",
            "10 seconds",
          )
          const tRecovered = Date.now()
          expect(Object.keys(recovered)).toEqual(expect.arrayContaining(["github", ...RACE_SERVERS]))
          // (d) Every fresh pending→connected transition published exactly once:
          // 1 (race-s1 on S1) + 6 (all servers fresh on rebuilt S2, race-s1 included).
          // Re-status calls never re-publish for already-connected servers.
          expect(yield* changedCount(seen, RACE_SERVERS.length + 1)).toBe(RACE_SERVERS.length + 1)

          console.log(
            [
              "tui-stuck-race verdict: FIXED — recovery fetch publishes ToolsChanged per fresh connect",
              `timeline: fetch#1 settled S1 in ${tFirst - started}ms (1 connected, 0 pending); ` +
                `merge landed at +${tMerged - started}ms (gate released +${tReleased - started}ms); ` +
                `fetch#2 recovered 6/6 connected at +${tRecovered - started}ms`,
              `events during merge+recovery: ${seen.filter((type) => type === "mcp.tools.changed").length} mcp.tools.changed (1 pre-merge + 6 post-merge)`,
              "consumer impact: TUI pollMcpUntilSettled re-polls on the event, store recovers with no dialog open",
            ].join("\n"),
          )

          yield* unsubscribe
        }),
      ),
    { config: { mcp: { github: { enabled: false }, "race-s1": { type: "local", command: ["echo", "test"] } } } },
  )
})
