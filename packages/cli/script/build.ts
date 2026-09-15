#!/usr/bin/env bun

import { $ } from "bun"
import fs from "node:fs"
import { rm } from "node:fs/promises"
import path from "node:path"
import { Script } from "@opencode-ai/script"
import { createSolidTransformPlugin } from "@opentui/solid/bun-plugin"
import pkg from "../package.json"
import { modelsData } from "./generate"

const dir = path.resolve(import.meta.dirname, "..")
const binary = "lildax"
process.chdir(dir)

const singleFlag = process.argv.includes("--single")
const baselineFlag = process.argv.includes("--baseline")
const skipInstall = process.argv.includes("--skip-install")
const cleanFlag = process.argv.includes("--clean")

if (cleanFlag) await rm("dist", { recursive: true, force: true })

// Incremental-build cache, same contract as packages/openaxe/script/build.ts:
// skip up-to-date targets and lockfile-unchanged installs; `--clean` wipes.
const buildInputs = ["package.json", "tsconfig.json", "script/build.ts", "script/generate.ts", "src"]
const rootLockfile = path.resolve(dir, "../../bun.lock")
const installStamp = path.resolve(dir, "node_modules/.cli-build-install-stamp")

async function newestInputMtime(): Promise<number> {
  let newest = 0
  for (const input of buildInputs) {
    const abs = path.resolve(dir, input)
    if (!fs.existsSync(abs)) continue
    if (fs.statSync(abs).isDirectory()) {
      for await (const file of new Bun.Glob("**/*").scan({ cwd: abs, onlyFiles: true })) {
        const mtime = fs.statSync(path.join(abs, file)).mtimeMs
        if (mtime > newest) newest = mtime
      }
    } else {
      const mtime = fs.statSync(abs).mtimeMs
      if (mtime > newest) newest = mtime
    }
  }
  if (fs.existsSync(rootLockfile)) {
    const lockMtime = fs.statSync(rootLockfile).mtimeMs
    if (lockMtime > newest) newest = lockMtime
  }
  return newest
}

async function nativeInstallsUpToDate(): Promise<boolean> {
  try {
    const stamp = (await Bun.file(installStamp).text()).trim()
    return stamp === Bun.hash(await Bun.file(rootLockfile).text()).toString()
  } catch {
    return false
  }
}

const sourcemapsFlag = process.argv.includes("--sourcemaps")
const plugin = createSolidTransformPlugin()

// Patch tiktoken's CJS wasm loader: inside compiled binaries __dirname is a
// forward-slash bunfs path (B:/~BUN/root/... on win32) while path.sep is "\\",
// so its separator-based candidate walk collapses → "Missing tiktoken_bg.wasm".
// The wasm is copied next to every binary below; check there via process.execPath.
const patchTiktokenLoader: Bun.BunPlugin = {
  name: "patch-tiktoken-loader",
  setup(build) {
    build.onLoad({ filter: /tiktoken[\\/]lite[\\/]tiktoken\.cjs$/ }, async (args) => {
      const source = await Bun.file(args.path).text()
      const needle = 'candidates.unshift(path.join(__dirname, "./tiktoken_bg.wasm"));'
      if (!source.includes(needle)) {
        console.warn(`  warning: tiktoken loader changed shape, patch skipped: ${args.path}`)
        return { contents: source, loader: "js" }
      }
      const patch = [
        'if (typeof process !== "undefined" && process.execPath) {',
        '  candidates.unshift(path.join(path.dirname(process.execPath), "tiktoken_bg.wasm"));',
        "}",
        needle,
      ].join("\n")
      return { contents: source.replace(needle, patch), loader: "js" }
    })
  },
}

function platformSuffix(item: (typeof allTargets)[number]) {
  // npm packages use "win32", not "windows" — keep the npm platform name
  return `${item.os}-${item.arch}${item.abi === "musl" ? "-musl" : ""}`
}

function nativeLibName(os: string) {
  if (os === "win32") return "opentui.dll"
  if (os === "darwin") return "libopentui.dylib"
  return "libopentui.so"
}

function resolveTiktokenWasm(from: string): string | undefined {
  try {
    const glob = new Bun.Glob(".bun/tiktoken@*/node_modules/tiktoken/lite/tiktoken_bg.wasm")
    for (const match of glob.scanSync({ cwd: path.join(from, "node_modules"), absolute: true })) return match
  } catch {
    return undefined
  }
  return undefined
}

const allTargets: {
  os: string
  arch: "arm64" | "x64"
  abi?: "musl"
  avx2?: false
}[] = [
  { os: "linux", arch: "arm64" },
  { os: "linux", arch: "x64" },
  { os: "linux", arch: "x64", avx2: false },
  { os: "linux", arch: "arm64", abi: "musl" },
  { os: "linux", arch: "x64", abi: "musl" },
  { os: "linux", arch: "x64", abi: "musl", avx2: false },
  { os: "darwin", arch: "arm64" },
  { os: "darwin", arch: "x64" },
  { os: "darwin", arch: "x64", avx2: false },
  { os: "win32", arch: "arm64" },
  { os: "win32", arch: "x64" },
  { os: "win32", arch: "x64", avx2: false },
]

const targets = singleFlag
  ? allTargets.filter((item) => {
      if (item.os !== process.platform || item.arch !== process.arch) return false
      if (item.avx2 === false) return baselineFlag
      return item.abi === undefined
    })
  : allTargets

function compileTarget(item: (typeof allTargets)[number]): Bun.Build.CompileTarget {
  const arch = item.arch
  if (item.os === "win32") {
    if (arch === "arm64") return "bun-windows-arm64"
    return item.avx2 === false ? "bun-windows-x64-baseline" : "bun-windows-x64"
  }
  if (item.os === "darwin") {
    return item.avx2 === false ? `bun-darwin-${arch}-baseline` : `bun-darwin-${arch}`
  }
  if (item.abi === "musl") {
    return item.avx2 === false ? `bun-linux-${arch}-baseline-musl` : `bun-linux-${arch}-musl`
  }
  return item.avx2 === false ? `bun-linux-${arch}-baseline` : `bun-linux-${arch}`
}

if (!skipInstall && !(await nativeInstallsUpToDate())) {
  await $`bun install --os="*" --cpu="*" @opentui/core@${pkg.dependencies["@opentui/core"]}`
  try {
    await Bun.write(installStamp, Bun.hash(await Bun.file(rootLockfile).text()).toString())
  } catch {
    // best-effort: a missing stamp just means installs run next time
  }
}

const inputMtime = await newestInputMtime()

const localParserWorker = path.resolve(dir, "node_modules/@opentui/core/parser.worker.js")
const rootParserWorker = path.resolve(dir, "../../node_modules/@opentui/core/parser.worker.js")
const parserWorker = fs.realpathSync(fs.existsSync(localParserWorker) ? localParserWorker : rootParserWorker)

for (const item of targets) {
  const target = [
    binary,
    item.os === "win32" ? "windows" : item.os,
    item.arch,
    item.avx2 === false ? "baseline" : undefined,
    item.abi,
  ]
    .filter(Boolean)
    .join("-")
  const name = target.replace(binary, "cli")
  if (!cleanFlag && fs.existsSync(`./dist/${name}/bin/${binary}`)) {
    const outMtime = fs.statSync(`./dist/${name}/bin/${binary}`).mtimeMs
    if (outMtime > inputMtime) {
      console.log(`skipping ${name} (up-to-date)`)
      continue
    }
  }
  console.log(`building ${name}`)
  const result = await Bun.build({
    entrypoints: ["./src/index.ts", parserWorker],
    tsconfig: "./tsconfig.json",
    plugins: [plugin, patchTiktokenLoader],
    external: ["node-gyp"],
    format: "esm",
    minify: true,
    sourcemap: sourcemapsFlag ? "linked" : "none",
    splitting: true,
    compile: {
      autoloadBunfig: false,
      autoloadDotenv: false,
      autoloadTsconfig: true,
      autoloadPackageJson: true,
      target: compileTarget(item),
      outfile: `./dist/${name}/bin/${binary}`,
      execArgv: [`--user-agent=${binary}/${Script.version}`, "--use-system-ca", "--"],
      windows: { icon: path.resolve(dir, "resources/icon.ico") },
    },
    define: {
      OPENAXE_VERSION: `'${Script.version}'`,
      OPENCODE_CLI_NAME: `'${binary}'`,
      OPENCODE_MODELS_DEV: modelsData,
      OPENAXE_CHANNEL: `'${Script.channel}'`,
      OPENCODE_LIBC: item.os === "linux" ? `'${item.abi ?? "glibc"}'` : "undefined",
      // FFF_LIBC selects the fff native lib variant: "musl" or "gnu".
      FFF_LIBC: item.os === "linux" ? `'${item.abi ?? "gnu"}'` : "undefined",
      OTUI_TREE_SITTER_WORKER_PATH:
        (item.os === "win32" ? '"B:/~BUN/root/' : '"/$bunfs/root/') +
        path.relative(dir, parserWorker).replaceAll("\\", "/") +
        '"',
      ...(item.os === "linux" ? { "process.env.OPENTUI_LIBC": JSON.stringify(item.abi ?? "glibc") } : {}),
    },
  })

  if (!result.success) {
    for (const log of result.logs) console.error(log)
    process.exit(1)
  }

  await Bun.write(
    `./dist/${name}/package.json`,
    JSON.stringify(
      {
        name: `@opencode-ai/${name}`,
        version: Script.version,
        license: "MIT",
        repository: { type: "git", url: "git+https://github.com/dressedinblack5/openaxe.git" },
        os: [item.os],
        cpu: [item.arch],
      },
      null,
      2,
    ),
  )

  // Copy vec0 native extension next to binary for sqlite-vec embeddings; the
  // compiled binary resolves it via process.execPath (see core vec.ts).
  try {
    const vec0Name = item.os === "win32" ? "vec0.dll" : item.os === "darwin" ? "vec0.dylib" : "vec0.so"
    const platformPkg = `sqlite-vec-${item.os === "win32" ? "windows" : item.os}-${item.arch}`
    const localVec = path.resolve(dir, `node_modules/${platformPkg}/${vec0Name}`)
    const rootVec = path.resolve(dir, `../../node_modules/${platformPkg}/${vec0Name}`)
    const src = fs.realpathSync(fs.existsSync(localVec) ? localVec : rootVec)
    await $`cp ${src} ./dist/${name}/bin/${vec0Name}`
  } catch {
    console.warn(`  warning: could not copy vec0 for ${name}`)
  }

  try {
    const libName = nativeLibName(item.os)
    const platformPkg = `@opentui/core-${platformSuffix(item)}`
    const localLib = path.resolve(dir, `node_modules/${platformPkg}/${libName}`)
    const rootLib = path.resolve(dir, `../../node_modules/${platformPkg}/${libName}`)
    const src = fs.realpathSync(fs.existsSync(localLib) ? localLib : rootLib)
    await $`cp ${src} ./dist/${name}/bin/${libName}`
  } catch {
    console.warn(`  warning: could not copy native lib for ${name}`)
  }

  try {
    const wasmSrc =
      resolveTiktokenWasm(dir) ?? resolveTiktokenWasm(path.resolve(dir, "../.."))
    if (!wasmSrc) throw new Error("tiktoken_bg.wasm not found")
    await $`cp ${wasmSrc} ./dist/${name}/bin/tiktoken_bg.wasm`
  } catch {
    console.warn(`  warning: could not copy tiktoken_bg.wasm for ${name}`)
  }
}
