import { PermissionV1 } from "@opencode-ai/core/v1/permission"
import { afterEach, describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import path from "path"
import { Agent } from "../../src/agent/agent"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { LSP } from "@/lsp/lsp"
import { MessageID, SessionID } from "../../src/session/schema"
import { Tool } from "@/tool/tool"
import { Truncate } from "@/tool/truncate"
import { LspTool } from "../../src/tool/lsp"
import { disposeAllInstances, TestInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

afterEach(async () => {
  await disposeAllInstances()
})

const ctx = {
  sessionID: SessionID.make("ses_test"),
  messageID: MessageID.make("msg_test"),
  callID: "",
  agent: "build",
  abort: AbortSignal.any([]),
  messages: [],
  metadata: () => Effect.void,
  ask: () => Effect.void,
}

const workspaceSymbolQueries: string[] = []
const calls: string[] = []
const track = <A>(name: string, result: A) =>
  Effect.sync(() => {
    calls.push(name)
    return result
  })

const lsp = Layer.succeed(
  LSP.Service,
  LSP.Service.of({
    init: () => Effect.void,
    status: () => Effect.succeed([]),
    hasClients: () => track("hasClients", true),
    touchFile: () => track("touchFile", undefined),
    diagnostics: () => Effect.succeed({}),
    hover: () => track("hover", []),
    definition: () => track("definition", []),
    references: () => track("references", []),
    implementation: () => track("implementation", []),
    documentSymbol: () => track("documentSymbol", []),
    workspaceSymbol: (query) =>
      Effect.sync(() => {
        calls.push("workspaceSymbol")
        workspaceSymbolQueries.push(query)
        return []
      }),
    prepareCallHierarchy: () => track("prepareCallHierarchy", []),
    incomingCalls: () => track("incomingCalls", []),
    outgoingCalls: () => track("outgoingCalls", []),
    codeAction: () => track("codeAction", []),
    rename: () => track("rename", []),
    prepareRename: () => track("prepareRename", []),
    typeDefinition: () => track("typeDefinition", []),
    signatureHelp: () => track("signatureHelp", []),
    completion: () => track("completion", []),
    formatting: () => track("formatting", []),
    applyCodeAction: () => track("applyCodeAction", []),
    removeClients: () => Effect.void,
  }),
)

const it = testEffect(
  Layer.mergeAll(Agent.defaultLayer, FSUtil.defaultLayer, CrossSpawnSpawner.defaultLayer, Truncate.defaultLayer, lsp),
)

const init = Effect.fn("LspToolTest.init")(function* () {
  const info = yield* LspTool
  return yield* info.init()
})

const run = Effect.fn("LspToolTest.run")(function* (
  args: Tool.InferParameters<typeof LspTool>,
  next: Tool.Context = ctx,
) {
  const tool = yield* init()
  return yield* tool.execute(args, next)
})

const put = Effect.fn("LspToolTest.put")(function* (file: string) {
  const fs = yield* FSUtil.Service
  yield* fs.writeWithDirs(file, "export const x = 1\n")
})

const asks = () => {
  const items: Array<Omit<PermissionV1.Request, "id" | "sessionID" | "tool">> = []
  return {
    items,
    next: {
      ...ctx,
      ask: (req: Omit<PermissionV1.Request, "id" | "sessionID" | "tool">) =>
        Effect.sync(() => {
          items.push(req)
        }),
    },
  }
}

describe("tool.lsp", () => {
  describe("permission metadata", () => {
    it.instance(
      "keeps cursor details for position-based operations",
      () =>
        Effect.gen(function* () {
          const dir = (yield* TestInstance).directory
          const file = path.join(dir, "test.ts")
          yield* put(file)

          const { items, next } = asks()
          const result = yield* run({ operation: "goToDefinition", filePath: file, line: 3, character: 7 }, next)
          const req = items.find((item) => item.permission === "lsp")

          expect(req).toBeDefined()
          expect(req!.metadata).toEqual({
            operation: "goToDefinition",
            filePath: file,
            line: 3,
            character: 7,
          })
          expect(result.title).toBe("goToDefinition test.ts:3:7")
        }),
      { git: true },
    )

    it.instance(
      "omits cursor details for documentSymbol",
      () =>
        Effect.gen(function* () {
          const dir = (yield* TestInstance).directory
          const file = path.join(dir, "test.ts")
          yield* put(file)

          const { items, next } = asks()
          const result = yield* run({ operation: "documentSymbol", filePath: file, line: 3, character: 7 }, next)
          const req = items.find((item) => item.permission === "lsp")

          expect(req).toBeDefined()
          expect(req!.metadata).toEqual({
            operation: "documentSymbol",
            filePath: file,
          })
          expect(result.title).toBe("documentSymbol test.ts")
        }),
      { git: true },
    )

    it.instance(
      "omits file and cursor details for workspaceSymbol",
      () =>
        Effect.gen(function* () {
          const dir = (yield* TestInstance).directory
          workspaceSymbolQueries.length = 0
          const file = path.join(dir, "test.ts")
          yield* put(file)

          const { items, next } = asks()
          const result = yield* run({ operation: "workspaceSymbol", filePath: file, line: 3, character: 7 }, next)
          const req = items.find((item) => item.permission === "lsp")

          expect(req).toBeDefined()
          expect(req!.metadata).toEqual({
            operation: "workspaceSymbol",
          })
          expect(result.title).toBe("workspaceSymbol")
        }),
      { git: true },
    )

    it.instance(
      "passes workspaceSymbol query to LSP",
      () =>
        Effect.gen(function* () {
          const dir = (yield* TestInstance).directory
          workspaceSymbolQueries.length = 0
          const file = path.join(dir, "test.ts")
          yield* put(file)

          yield* run({ operation: "workspaceSymbol", filePath: file, line: 3, character: 7, query: "TestSymbol" })
          yield* run({ operation: "workspaceSymbol", filePath: file, line: 3, character: 7 })

          expect(workspaceSymbolQueries).toEqual(["TestSymbol", ""])
        }),
      { git: true },
    )
  })

  it.instance(
    "dispatches all 17 LSP operations",
    () =>
      Effect.gen(function* () {
        const dir = (yield* TestInstance).directory
        const file = path.join(dir, "test.ts")
        yield* put(file)
        calls.length = 0
        const cases: Array<[Tool.InferParameters<typeof LspTool>, string]> = [
          [{ operation: "goToDefinition", filePath: file, line: 1, character: 1 }, "definition"],
          [{ operation: "findReferences", filePath: file, line: 1, character: 1 }, "references"],
          [{ operation: "hover", filePath: file, line: 1, character: 1 }, "hover"],
          [{ operation: "documentSymbol", filePath: file, line: 1, character: 1 }, "documentSymbol"],
          [{ operation: "workspaceSymbol", filePath: file, line: 1, character: 1 }, "workspaceSymbol"],
          [{ operation: "goToImplementation", filePath: file, line: 1, character: 1 }, "implementation"],
          [{ operation: "prepareCallHierarchy", filePath: file, line: 1, character: 1 }, "prepareCallHierarchy"],
          [{ operation: "incomingCalls", filePath: file, line: 1, character: 1 }, "incomingCalls"],
          [{ operation: "outgoingCalls", filePath: file, line: 1, character: 1 }, "outgoingCalls"],
          [{ operation: "codeAction", filePath: file, line: 1, character: 1 }, "codeAction"],
          [{ operation: "rename", filePath: file, line: 1, character: 1, newName: "renamed" }, "rename"],
          [{ operation: "prepareRename", filePath: file, line: 1, character: 1 }, "prepareRename"],
          [{ operation: "typeDefinition", filePath: file, line: 1, character: 1 }, "typeDefinition"],
          [{ operation: "signatureHelp", filePath: file, line: 1, character: 1 }, "signatureHelp"],
          [{ operation: "completion", filePath: file, line: 1, character: 1 }, "completion"],
          [{ operation: "formatting", filePath: file, line: 1, character: 1 }, "formatting"],
          [{ operation: "applyCodeAction", filePath: file, line: 1, character: 1, title: "Fix" }, "applyCodeAction"],
        ]
        for (const [args] of cases) {
          const result = yield* run(args)
          expect(result.title).toContain(args.operation)
          expect(result.output).toContain(args.operation)
        }
        expect(cases.length).toBe(17)
        expect(calls).toEqual(
          cases.flatMap(([, method]) => ["hasClients", "touchFile", method]),
        )
      }),
    { git: true },
  )
})
