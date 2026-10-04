import { Schema } from "effect"
import { isAbsolute, join, relative } from "path"
import { Effect, Scope } from "effect"
import type { Context } from "./tool"
import { define } from "./tool"
import { usesPatchModel } from "./apply_patch"
import { LSP } from "@/lsp/lsp"
import { createTwoFilesPatch } from "diff"
import DESCRIPTION from "./write.txt"
import { EventV2Bridge } from "@/event-v2-bridge"
import { FileSystem } from "@opencode-ai/core/filesystem"
import { Watcher } from "@opencode-ai/core/filesystem/watcher"
import { Format } from "../format"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { InstanceState } from "@/effect/instance-state"
import { trimDiff } from "./edit"
import { assertExternalDirectoryEffect } from "./external-directory"
import { split, join as bomJoin, readFile, syncFile } from "@/util/bom"

export const Parameters = Schema.Struct({
  content: Schema.String.annotate({ description: "The content to write to the file" }),
  filePath: Schema.String.annotate({
    description: "The absolute path to the file to write (must be absolute, not relative)",
  }),
})

export const WriteTool = define(
  "write",
  Effect.gen(function* () {
    const lsp = yield* LSP.Service
    const fs = yield* FSUtil.Service
    const events = yield* EventV2Bridge.Service
    const format = yield* Format.Service
    const scope = yield* Scope.Scope

    return {
      description: DESCRIPTION,
      parameters: Parameters,
      execute: (params: { content: string; filePath: string }, ctx: Context) =>
        Effect.gen(function* () {
          const instance = yield* InstanceState.context
          const filepath = isAbsolute(params.filePath) ? params.filePath : join(instance.directory, params.filePath)
          yield* assertExternalDirectoryEffect(ctx, filepath)

          const exists = yield* fs.existsSafe(filepath)
          const source = exists ? yield* readFile(fs, filepath) : { bom: false, text: "" }
          const next = split(params.content)
          const desiredBom = source.bom || next.bom
          const contentOld = source.text
          const contentNew = next.text

          const diff = trimDiff(createTwoFilesPatch(filepath, filepath, contentOld, contentNew))
          yield* ctx.ask({
            permission: "edit",
            patterns: [relative(instance.worktree, filepath)],
            always: ["*"],
            metadata: {
              filepath,
              diff,
            },
          })

          yield* fs.writeWithDirs(filepath, bomJoin(contentNew, desiredBom))
          if (yield* format.file(filepath)) {
            yield* syncFile(fs, filepath, desiredBom)
          }
          yield* events.publish(FileSystem.Event.Edited, { file: filepath })
          yield* events.publish(Watcher.Event.Updated, {
            file: filepath,
            event: exists ? "change" : "add",
          })

          const output = "Wrote file successfully."
          yield* lsp.touchFile(filepath, "document").pipe(Effect.ignoreCause, Effect.forkIn(scope))

          return {
            title: relative(instance.worktree, filepath),
            metadata: {
              diagnostics: {},
              filepath,
              exists: exists,
            },
            output,
          }
        }).pipe(Effect.orDie),
    }
  }),
  {
    available: ({ modelID }) => modelID === undefined || !usesPatchModel(modelID),
  },
)
