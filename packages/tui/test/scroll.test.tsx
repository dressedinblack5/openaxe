import { expect, test } from "bun:test"
import { testRender } from "@opentui/solid"
import { createSignal, For } from "solid-js"
import type { ScrollBoxRenderable } from "@opentui/core"

// Locks the session scroll contract: sticky follow is owned by OpenTUI's
// layout pass (a separate rAF driver flickered the header), and manual
// scrolls detach until the bottom. If an OpenTUI upgrade changes this, fail here.

function fixture() {
  let scroll: ScrollBoxRenderable | undefined
  let grow: ((n: number) => void) | undefined
  function Fixture() {
    const [count, setCount] = createSignal(12)
    grow = (n) => setCount(n)
    return (
      <scrollbox
        ref={(r) => {
          scroll = r
        }}
        height={5}
        stickyScroll={true}
        stickyStart="bottom"
      >
        <For each={Array.from({ length: count() }, (_, i) => i)}>{(i) => <text>line {i}</text>}</For>
      </scrollbox>
    )
  }
  const box = () => {
    if (!scroll) throw new Error("scrollbox not mounted")
    return scroll
  }
  const growLines = (n: number) => {
    if (!grow) throw new Error("fixture not mounted")
    grow(n)
  }
  return { Fixture, box, growLines }
}

async function frames(app: Awaited<ReturnType<typeof testRender>>, n = 4) {
  for (let i = 0; i < n; i++) await app.renderOnce()
}

test("sticky follow holds position after a scrollTop scroll away from bottom", async () => {
  const { Fixture, box, growLines } = fixture()
  const app = await testRender(() => <Fixture />, { width: 40, height: 10 })
  try {
    await frames(app)
    // Pinned at bottom once content exceeds the viewport.
    expect(box().scrollTop).toBe(box().scrollHeight - box().viewport.height)

    // User scrolls up through the setter path (what the session route does).
    box().scrollTop -= 3
    const held = box().scrollTop
    growLines(16)
    await frames(app)
    expect(box().scrollTop).toBe(held)

    // Returning to the bottom re-engages follow on the next growth.
    box().scrollTop = box().scrollHeight
    growLines(20)
    await frames(app)
    expect(box().scrollTop).toBe(box().scrollHeight - box().viewport.height)
  } finally {
    app.renderer.destroy()
  }
})

test("scrollBy also holds position after manual scroll away from bottom", async () => {
  const { Fixture, box, growLines } = fixture()
  const app = await testRender(() => <Fixture />, { width: 40, height: 10 })
  try {
    await frames(app)
    box().scrollBy(-3)
    const afterScroll = box().scrollTop
    growLines(16)
    await frames(app)
    // In 0.4.2 scrollBy reaches the manual-scroll sync through the inner
    // slider's onChange (scrollPosition setter -> slider -> onChange ->
    // updateStickyState), so it holds like the scrollTop setter path. The
    // session route's keyboard scrolls rely on this; flag if it changes.
    expect(box().scrollTop).toBe(afterScroll)
  } finally {
    app.renderer.destroy()
  }
})
