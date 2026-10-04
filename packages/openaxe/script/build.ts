#!/usr/bin/env bun

import { $ } from "bun"
import fs from "fs"
import path from "path"
import { fileURLToPath } from "url"
import { createSolidTransformPlugin } from "@opentui/solid/bun-plugin"

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const dir = path.resolve(__dirname, "..")

process.chdir(dir)

const generated = await import("./generate.ts")

import { Script } from "@opencode-ai/script"
import pkg from "../package.json"

const singleFlag = process.argv.includes("--single")
const baselineFlag = process.argv.includes("--baseline")
const skipInstall = process.argv.includes("--skip-install")
const cleanFlag = process.argv.includes("--clean")
const sourcemapsFlag = process.argv.includes("--sourcemaps")
const plugin = createSolidTransformPlugin()
const skipEmbedWebUi = process.argv.includes("--skip-embed-web-ui")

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

const createEmbeddedWebUIBundle = async () => {
  const appDir = path.join(import.meta.dirname, "../../app")
  if (!fs.existsSync(appDir)) {
    console.log(`Skipping embedded Web UI (${appDir} not found)`)
    return null
  }
  console.log(`Building Web UI to embed in the binary`)
  const dist = path.join(appDir, "dist")
  await $`OPENCODE_CHANNEL=${Script.channel} bun run --cwd ${appDir} build`
  const files = (await Array.fromAsync(new Bun.Glob("**/*").scan({ cwd: dist })))
    .map((file) => file.replaceAll("\\", "/"))
    .filter((file) => !file.endsWith(".map"))
    .sort()
  const imports = files.map((file, i) => {
    const spec = path.relative(dir, path.join(dist, file)).replaceAll("\\", "/")
    return `import file_${i} from ${JSON.stringify(spec.startsWith(".") ? spec : `./${spec}`)} with { type: "file" };`
  })
  const entries = files.map((file, i) => `  ${JSON.stringify(file)}: file_${i},`)
  return [
    `// Import all files as file_$i with type: "file"`,
    ...imports,
    `// Export with original mappings`,
    `export default {`,
    ...entries,
    `}`,
  ].join("\n")
}

// Copy tiktoken_bg.wasm for @anthropic-ai/tokenizer (used by token.ts)
const tiktokenWasmPath = path.resolve(
  dir,
  "../../node_modules/.bun/tiktoken@1.0.22/node_modules/tiktoken/lite/tiktoken_bg.wasm",
)
const tiktokenWasmDest = path.resolve(dir, "src/tiktoken_bg.wasm")
if (fs.existsSync(tiktokenWasmPath)) {
  const destStat = fs.existsSync(tiktokenWasmDest) ? fs.statSync(tiktokenWasmDest) : null
  // Avoid touching the dest on every run: src/tiktoken_bg.wasm feeds the
  // up-to-date check below, so a needless copy would defeat the build cache.
  if (!destStat || fs.statSync(tiktokenWasmPath).mtimeMs > destStat.mtimeMs) {
    fs.copyFileSync(tiktokenWasmPath, tiktokenWasmDest)
  }
}

const embeddedFileMap = skipEmbedWebUi ? null : await createEmbeddedWebUIBundle()

const allTargets: {
  os: string
  arch: "arm64" | "x64"
  abi?: "musl"
  avx2?: false
}[] = [
  {
    os: "linux",
    arch: "arm64",
  },
  {
    os: "linux",
    arch: "x64",
  },
  {
    os: "linux",
    arch: "x64",
    avx2: false,
  },
  {
    os: "linux",
    arch: "arm64",
    abi: "musl",
  },
  {
    os: "linux",
    arch: "x64",
    abi: "musl",
  },
  {
    os: "linux",
    arch: "x64",
    abi: "musl",
    avx2: false,
  },
  {
    os: "darwin",
    arch: "arm64",
  },
  {
    os: "darwin",
    arch: "x64",
  },
  {
    os: "win32",
    arch: "x64",
  },
  {
    os: "win32",
    arch: "x64",
    avx2: false,
  },
  {
    os: "win32",
    arch: "arm64",
  },
]

const targets = singleFlag
  ? allTargets.filter((item) => {
      if (item.os !== process.platform || item.arch !== process.arch) {
        return false
      }

      // When building for the current platform, prefer a single native binary by default.
      // Baseline binaries require additional Bun artifacts and can be flaky to download.
      if (item.avx2 === false) {
        return baselineFlag
      }

      // also skip abi-specific builds for the same reason
      if (item.abi !== undefined) {
        return false
      }

      return true
    })
  : allTargets

// Filter by TARGETS env var (comma-separated target names like "windows-x64,windows-arm64")
const targetsEnv = process.env.TARGETS
if (targetsEnv) {
  const targetNames = targetsEnv.split(",").map((s) => s.trim())
  const filtered = targets.filter((t) => {
    const name = `${t.os}-${t.arch}${t.abi === "musl" ? "-musl" : ""}${t.avx2 === false ? "-baseline" : ""}`.replace(
      "win32",
      "windows",
    )
    return targetNames.includes(name)
  })
  if (filtered.length === 0) {
    console.error(`No targets matched TARGETS="${targetsEnv}"`)
    process.exit(1)
  }
  targets.splice(0, targets.length, ...filtered)
}

// Incremental-build cache: skip targets whose outputs are newer than every
// input, and skip the hoisted platform installs when the lockfile is
// unchanged. `--clean` restores the old full-wipe behavior. The cache stays
// correct because every build input participates in the mtime/hash check.
const buildInputs = ["package.json", "tsconfig.json", "script/build.ts", "script/generate.ts", "src"]
const rootLockfile = path.resolve(dir, "../../bun.lock")
const installStamp = path.resolve(dir, "node_modules/.openaxe-build-install-stamp")

async function newestInputMtime(): Promise<number> {
  let newest = 0
  for (const input of buildInputs) {
    const abs = path.resolve(dir, input)
    if (!fs.existsSync(abs)) continue
    if (fs.statSync(abs).isDirectory()) {
      const glob = new Bun.Glob("**/*")
      for await (const file of glob.scan({ cwd: abs, onlyFiles: true })) {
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

async function markNativeInstallsUpToDate(): Promise<void> {
  try {
    await Bun.write(installStamp, Bun.hash(await Bun.file(rootLockfile).text()).toString())
  } catch {
    // best-effort: a missing stamp just means installs run next time
  }
}

if (cleanFlag) await $`rm -rf dist`
await $`mkdir -p ${dir}/bin`

const inputMtime = await newestInputMtime()

const binaries: Record<string, string> = {}
if (!skipInstall && !(await nativeInstallsUpToDate())) {
  await $`bun install --linker hoisted --ignore-scripts --os="*" --cpu="*" @opentui/core@${pkg.dependencies["@opentui/core"]}`
  await $`bun install --linker hoisted --ignore-scripts --os="*" --cpu="*" @parcel/watcher@${pkg.dependencies["@parcel/watcher"]}`
  await $`bun install --linker hoisted --ignore-scripts --os="*" --cpu="*" @ff-labs/fff-bun@${pkg.dependencies["@ff-labs/fff-bun"]}`
  await markNativeInstallsUpToDate()
}

function distName(item: (typeof allTargets)[number]) {
  return [
    pkg.name,
    // changing to win32 flags npm for some reason
    item.os === "win32" ? "windows" : item.os,
    item.arch,
    item.avx2 === false ? "baseline" : undefined,
    item.abi === undefined ? undefined : item.abi,
  ]
    .filter(Boolean)
    .join("-")
}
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
function platformSuffix(item: (typeof allTargets)[number]) {
  // npm packages use "win32", not "windows" — keep the npm platform name
  return `${item.os}-${item.arch}${item.abi === "musl" ? "-musl" : ""}`
}
function nativeLibName(os: string) {
  if (os === "win32") return "opentui.dll"
  if (os === "darwin") return "libopentui.dylib"
  return "libopentui.so"
}
function nativeCopyDir(item: (typeof allTargets)[number]) {
  return `dist/${distName(item)}/bin`
}

for (const item of targets) {
  const name = distName(item)
  const outfile = `dist/${name}/bin/openaxe`
  if (!cleanFlag && fs.existsSync(outfile) && fs.statSync(outfile).mtimeMs > inputMtime) {
    console.log(`skipping ${name} (up-to-date)`)
    binaries[name] = pkg.version
    continue
  }
  console.log(`building ${name}`)
  await $`mkdir -p dist/${name}/bin`

  const localPath = path.resolve(dir, "node_modules/@opentui/core/parser.worker.js")
  const rootPath = path.resolve(dir, "../../node_modules/@opentui/core/parser.worker.js")
  const parserWorker = fs.realpathSync(fs.existsSync(localPath) ? localPath : rootPath)
  const workerPath = "./src/cli/tui/worker.ts"

  // Use platform-specific bunfs root path based on target OS
  const bunfsRoot = item.os === "win32" ? "B:/~BUN/root/" : "/$bunfs/root/"
  const workerRelativePath = path.relative(dir, parserWorker).replaceAll("\\", "/")

  const result = await Bun.build({
    conditions: ["bun", "node"],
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
      outfile: `dist/${name}/bin/openaxe`,
      execArgv: [`--user-agent=openaxe/${pkg.version}`, "--use-system-ca", "--"],
      windows: {},
    },
    files: embeddedFileMap ? { "opencode-web-ui.gen.ts": embeddedFileMap } : {},
    entrypoints: ["./src/index.ts", parserWorker, workerPath, ...(embeddedFileMap ? ["opencode-web-ui.gen.ts"] : [])],
    define: {
      FFF_LIBC: JSON.stringify(item.abi === "musl" ? "musl" : "gnu"),
      OPENAXE_VERSION: `'${pkg.version}'`,
      OPENCODE_MODELS_DEV: generated.modelsData,
      OTUI_TREE_SITTER_WORKER_PATH: bunfsRoot + workerRelativePath,
      OPENCODE_WORKER_PATH: workerPath,
      OPENAXE_CHANNEL: `'${Script.channel}'`,
      OPENCODE_LIBC: item.os === "linux" ? `'${item.abi ?? "glibc"}'` : "",
      ...(item.os === "linux" ? { "process.env.OPENTUI_LIBC": JSON.stringify(item.abi ?? "glibc") } : {}),
    },
  })

  if (!result.success) {
    for (const log of result.logs) console.error(log)
    process.exit(1)
  }

  // Smoke test: only run if binary is for current platform
  if (item.os === process.platform && item.arch === process.arch && !item.abi) {
    const binaryPath = `dist/${name}/bin/openaxe`
    console.log(`Running smoke test: ${binaryPath} --version`)
    try {
      const versionOutput = await $`${binaryPath} --version`.text()
      console.log(`Smoke test passed: ${versionOutput.trim()}`)
    } catch (e) {
      console.error(`Smoke test failed for ${name}:`, e)
      process.exit(1)
    }
  }

  try {
    const libName = nativeLibName(item.os)
    // Resolve from hoisted node_modules (same pattern as parser.worker.js);
    // the bun install cache path is unreliable on Windows (invalid /C:/ prefix,
    // version-mismatched cache keys).
    const platformPkg = `@opentui/core-${platformSuffix(item)}`
    const localLib = path.resolve(dir, `node_modules/${platformPkg}/${libName}`)
    const rootLib = path.resolve(dir, `../../node_modules/${platformPkg}/${libName}`)
    const src = fs.realpathSync(fs.existsSync(localLib) ? localLib : rootLib)
    const dst = `${nativeCopyDir(item)}/${libName}`
    await $`cp ${src} ${dst}`
    // Copy alongside the repo's bin/openaxe so bun link global install
    // and dist installations both find libopentui.so via process.execPath.
    if (item.os === process.platform && item.arch === process.arch && !item.abi) {
      await $`cp ${src} ${dir}/bin/${libName}`
    }
  } catch {
    console.warn(`  warning: could not copy native lib for ${name}`)
  }

  // Copy tiktoken_bg.wasm next to binary for @anthropic-ai/tokenizer
  try {
    const wasmSrc = path.resolve(dir, "src/tiktoken_bg.wasm")
    const wasmDst = `${nativeCopyDir(item)}/tiktoken_bg.wasm`
    if (fs.existsSync(wasmSrc)) {
      await $`cp ${wasmSrc} ${wasmDst}`
      if (item.os === process.platform && item.arch === process.arch && !item.abi) {
        await $`cp ${wasmSrc} ${dir}/bin/tiktoken_bg.wasm`
      }
    }
  } catch {
    console.warn(`  warning: could not copy tiktoken_bg.wasm for ${name}`)
  }

  // Copy vec0 native extension next to binary for sqlite-vec embeddings; the
  // compiled binary resolves it via process.execPath (see core vec.ts).
  try {
    const vec0Name = item.os === "win32" ? "vec0.dll" : item.os === "darwin" ? "vec0.dylib" : "vec0.so"
    const platformPkg = `sqlite-vec-${item.os === "win32" ? "windows" : item.os}-${item.arch}`
    const localVec = path.resolve(dir, `node_modules/${platformPkg}/${vec0Name}`)
    const rootVec = path.resolve(dir, `../../node_modules/${platformPkg}/${vec0Name}`)
    const src = fs.realpathSync(fs.existsSync(localVec) ? localVec : rootVec)
    await $`cp ${src} ${nativeCopyDir(item)}/${vec0Name}`
    if (item.os === process.platform && item.arch === process.arch && !item.abi) {
      await $`cp ${src} ${dir}/bin/${vec0Name}`
    }
  } catch {
    console.warn(`  warning: could not copy vec0 for ${name}`)
  }

  await $`rm -rf ./dist/${name}/bin/tui`
  await Bun.file(`dist/${name}/package.json`).write(
    JSON.stringify(
      {
        name,
        version: pkg.version,
        preferUnplugged: true,
        os: [item.os],
        cpu: [item.arch],
        ...(item.abi ? { libc: [item.abi] } : {}),
      },
      null,
      2,
    ),
  )
  binaries[name] = pkg.version
}

if (Script.release) {
  for (const key of Object.keys(binaries)) {
    if (key.includes("linux")) {
      await $`tar -czf ../../${key}.tar.gz *`.cwd(`dist/${key}/bin`)
    } else if (key.includes("windows")) {
      // `zip` is not available on windows-latest runners; PowerShell is always present.
      await $`powershell.exe -NoProfile -Command "Compress-Archive -Path * -DestinationPath ../../${key}.zip -Force"`.cwd(
        `dist/${key}/bin`,
      )
    } else {
      await $`zip -r ../../${key}.zip *`.cwd(`dist/${key}/bin`)
    }
  }
  // Workflow handles release upload via softprops/action-gh-release and upload-assets job
}

export { binaries }
