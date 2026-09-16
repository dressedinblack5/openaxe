/** @jsxImportSource @opentui/solid */
import { Renderable, TextareaRenderable } from "@opentui/core"
import { createDefaultOpenTuiKeymap } from "@opentui/keymap/opentui"
import { testRender, useRenderer } from "@opentui/solid"
import { expect, test } from "bun:test"
import { mkdir } from "node:fs/promises"
import path from "node:path"
import { onCleanup, onMount } from "solid-js"
import { tmpdir } from "../../fixture/fixture"
import { createTuiResolvedConfig } from "../../fixture/tui-runtime"
import type { TuiKeybind } from "../../../src/config/keybind"
import { TestTuiContexts } from "../../fixture/tui-environment"

async function wait(fn: () => boolean, timeout = 2000) {
  const start = Date.now()
  while (!fn()) {
    if (Date.now() - start > timeout) throw new Error("timed out waiting for condition")
    await Bun.sleep(10)
  }
}

async function mountPrompt(input: {
  root: string
  keybinds: Partial<TuiKeybind.Keybinds>
  onConfirm: (value: string) => void
  onClose?: () => void
}) {
  const state = path.join(input.root, "state")
  await mkdir(state, { recursive: true })
  await Bun.write(path.join(state, "kv.json"), "{}")

  const [
    { DialogProvider, useDialog },
    { DialogPrompt },
    { KVProvider },
    { ThemeProvider },
    { TuiConfigProvider },
    { ToastProvider },
    { OpencodeKeymapProvider, registerOpencodeKeymap },
  ] = await Promise.all([
    import("../../../src/ui/dialog"),
    import("../../../src/ui/dialog-prompt"),
    import("../../../src/context/kv"),
    import("../../../src/context/theme"),
    import("../../../src/config"),
    import("../../../src/ui/toast"),
    import("../../../src/keymap"),
  ])

  function Prompt() {
    const dialog = useDialog()

    onMount(() => {
      dialog.replace(
        () => <DialogPrompt title="Rename Session" value="draft" onConfirm={input.onConfirm} />,
        input.onClose,
      )
    })

    return null
  }

  function Harness() {
    const renderer = useRenderer()
    const keymap = createDefaultOpenTuiKeymap(renderer)
    const resolvedConfig = createTuiResolvedConfig({
      keybinds: input.keybinds,
      leader_timeout: 1000,
    })
    const off = registerOpencodeKeymap(keymap, renderer, resolvedConfig)
    onCleanup(off)

    return (
       <TestTuiContexts
         directory={input.root}
         paths={{
           home: input.root,
           state,
           worktree: input.root,
         }}
       >
         <OpencodeKeymapProvider keymap={keymap}>
           <TuiConfigProvider config={resolvedConfig}>
              <KVProvider>
                <ToastProvider>
                  <ThemeProvider mode="dark">
                    <DialogProvider>
                      <Prompt />
                    </DialogProvider>
                  </ThemeProvider>
                </ToastProvider>
              </KVProvider>
           </TuiConfigProvider>
         </OpencodeKeymapProvider>
       </TestTuiContexts>
     )
  }

  const app = await testRender(() => <Harness />, { kittyKeyboard: true })
  return {
    app,
    async cleanup() {
      app.renderer.destroy()
    },
  }
}

test("dialog prompt submit wins when return is also input newline", async () => {
  await using tmp = await tmpdir()
  const confirmed: string[] = []
  const prompt = await mountPrompt({
    root: tmp.path,
    keybinds: {
      input_submit: "super+return",
      input_newline: "return,shift+return,alt+return,ctrl+j",
    },
    onConfirm: (value) => confirmed.push(value),
  })

  try {
    await wait(() => prompt.app.renderer.currentFocusedEditor instanceof TextareaRenderable)
    const textarea = prompt.app.renderer.currentFocusedEditor
    if (!(textarea instanceof TextareaRenderable)) throw new Error("expected focused dialog textarea")

    prompt.app.mockInput.pressEnter()

    expect(confirmed).toEqual(["draft"])
    expect(textarea.plainText).toBe("draft")
  } finally {
    await prompt.cleanup()
  }
})
test("dialog prompt submit can be rebound separately from input submit", async () => {
   await using tmp = await tmpdir()
   const confirmed: string[] = []
   const prompt = await mountPrompt({
     root: tmp.path,
     keybinds: {
       input_submit: "return",
       "dialog.prompt.submit": "ctrl+y",
     },
     onConfirm: (value) => confirmed.push(value),
   })

   try {
     await wait(() => prompt.app.renderer.currentFocusedEditor instanceof TextareaRenderable)
     const textarea = prompt.app.renderer.currentFocusedEditor
     if (!(textarea instanceof TextareaRenderable)) throw new Error("expected focused dialog textarea")

     prompt.app.mockInput.pressEnter()
     expect(confirmed).toEqual([])
     expect(textarea.plainText).toBe("draft")

     prompt.app.mockInput.pressKey("y", { ctrl: true })

     expect(confirmed).toEqual(["draft"])
   } finally {
     await prompt.cleanup()
   }
})

test("dialog closes on Escape with no selection", async () => {
   await using tmp = await tmpdir()
   const confirmed: string[] = []
   let closeCalls = 0
   const prompt = await mountPrompt({
     root: tmp.path,
     keybinds: {},
     onConfirm: (value) => confirmed.push(value),
     onClose: () => closeCalls++,
   })

   try {
     await wait(() => prompt.app.renderer.currentFocusedEditor instanceof TextareaRenderable)
     const textarea = prompt.app.renderer.currentFocusedEditor
     if (!(textarea instanceof TextareaRenderable)) throw new Error("expected focused dialog textarea")

     // Press Escape
     prompt.app.mockInput.pressEscape()

     // Dialog should have closed (onClose called)
     expect(closeCalls).toBe(1)
     // No confirm should have been triggered
// No confirm should have been triggered
     expect(confirmed).toEqual([])
   } finally {
     await prompt.cleanup()
   }
})

test("dialog closes on Escape with text selection", async () => {
   await using tmp = await tmpdir()
   const confirmed: string[] = []
   let closeCalls = 0
   const prompt = await mountPrompt({
     root: tmp.path,
     keybinds: {},
     onConfirm: (value) => confirmed.push(value),
     onClose: () => closeCalls++,
   })

   try {
     await wait(() => prompt.app.renderer.currentFocusedEditor instanceof TextareaRenderable)
     const textarea = prompt.app.renderer.currentFocusedEditor
     if (!(textarea instanceof TextareaRenderable)) throw new Error("expected focused dialog textarea")

    // Pump frames so layout runs: without it hitTest maps every cell to 0
    // and coordinate selection cannot touch the textarea.
    await prompt.app.flush()
    await prompt.app.waitForVisualIdle({ maxFrames: 30 }).catch(() => {})

    let textareaId: number | undefined
    for (const [id, renderable] of Renderable.renderablesByNumber) {
      if (renderable === textarea) {
        textareaId = id
        break
      }
    }
    const cells: { x: number; y: number }[] = []
    for (let y = 0; y < prompt.app.renderer.height; y++) {
      for (let x = 0; x < prompt.app.renderer.width; x++) {
        if (prompt.app.renderer.hitTest(x, y) === textareaId) cells.push({ x, y })
      }
    }
    const start = cells[0]
    const end = cells[Math.min(3, cells.length - 1)]
    if (!start || !end) throw new Error("expected dialog textarea to occupy viewport cells")

    prompt.app.renderer.startSelection(textarea, start.x, start.y)
      prompt.app.renderer.updateSelection(textarea, end.x, end.y, { finishDragging: true })
      expect(prompt.app.renderer.getSelection()?.getSelectedText()).toBeTruthy()

    prompt.app.mockInput.pressEscape()

    expect(closeCalls).toBe(1)
    expect(prompt.app.renderer.getSelection()).toBeNull()
    expect(confirmed).toEqual([])
   } finally {
     await prompt.cleanup()
   }
})

test("Escape does nothing when no dialog open", async () => {
   await using tmp = await tmpdir()
  // No dialog mounted
   const app = await testRender(() => {
     return (
       <TestTuiContexts
         directory={tmp.path}
         paths={{
           home: tmp.path,
           state: path.join(tmp.path, "state"),
           worktree: tmp.path,
         }}
       >
         <box>
           <text>no dialog</text>
         </box>
       </TestTuiContexts>
     )
  }, { kittyKeyboard: true })

  try {
    app.mockInput.pressEscape()
    expect(app.renderer.root.getChildren()).toHaveLength(1)
  } finally {
    app.renderer.destroy()
  }
})
