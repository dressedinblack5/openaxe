#!/usr/bin/env bun
import { fileURLToPath } from "node:url"

const dir = fileURLToPath(new URL("..", import.meta.url))
process.chdir(dir)

import { $ } from "bun"
import path from "node:path"

import { createClient } from "@hey-api/openapi-ts"

const opencode = path.resolve(dir, "../../openaxe")

// ponytail: timeout after 120s — Windows CI hangs on bun dev generate; falls back to committed openapi.json
const generated = await $`timeout 120 bun dev generate > ${dir}/openapi.json`.cwd(opencode).nothrow()
// The shell redirect truncates js/openapi.json before generate runs, so after
// a failure the file exists but is empty — and an empty spec hangs
// @hey-api/openapi-ts until the step times out. Only trust a non-empty spec;
// otherwise fall back to the committed packages/sdk/openapi.json.
const fresh = Bun.file(path.join(dir, "openapi.json"))
const useFresh = generated.exitCode === 0 && fresh.size > 0
if (!useFresh) {
  console.warn("bun dev generate failed, using committed openapi.json")
}

await createClient({
  input: useFresh ? "./openapi.json" : "../openapi.json",
  output: {
    path: "./src/v2/gen",
    tsConfigPath: path.join(dir, "tsconfig.json"),
    clean: true,
  },
  plugins: [
    {
      name: "@hey-api/typescript",
      exportFromIndex: false,
    },
    {
      name: "@hey-api/sdk",
      operations: {
        strategy: "single",
        containerName: "OpencodeClient",
        methods: "instance",
      },
      exportFromIndex: false,
      auth: false,
      paramsStructure: "flat",
    },
    {
      name: "@hey-api/client-fetch",
      exportFromIndex: false,
      baseUrl: "http://localhost:4096",
    },
  ],
})

// Patch a @hey-api/openapi-ts codegen bug: SseFn incorrectly passes the
// endpoint's TError into the second generic of ServerSentEventsResult, which
// is the AsyncGenerator's TReturn slot. Iterator return values have nothing
// to do with HTTP errors, and any consumer that calls `.return()` or returns
// from a mock generator gets type-checked against the wrong shape. Drop the
// arg so TReturn defaults to void.
const sseTypesPath = "./src/v2/gen/client/types.gen.ts"
const sseTypesFile = Bun.file(sseTypesPath)
const sseTypesSource = await sseTypesFile.text()
const sseTypesPatched = sseTypesSource.replace(
  "=> Promise<ServerSentEventsResult<TData, TError>>",
  "=> Promise<ServerSentEventsResult<TData>>",
)
if (sseTypesPatched === sseTypesSource) {
  throw new Error(`SseFn patch did not apply; @hey-api/openapi-ts output may have changed (${sseTypesPath})`)
}
await Bun.write(sseTypesPath, sseTypesPatched)

await $`bun prettier --write src/gen`
await $`bun prettier --write src/v2`
await $`rm -rf dist`
await $`bun tsc`
if (useFresh) await $`rm openapi.json`
