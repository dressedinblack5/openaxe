import { expect, test } from "bun:test"
import { RGBA } from "@opentui/core"
import { DEFAULT_THEMES, resolveTheme } from "../src/theme/index"

// Dark variants only: light variants are not locked yet. Floors are WCAG-style
// ratios; resolveTheme blends supplementary ink toward `text` to clear them.

const pairs: [string, string, number][] = [
  ["text", "background", 4.5],
  ["text", "backgroundPanel", 4.5],
  ["text", "backgroundElement", 4.5],
  ["text", "backgroundMenu", 4.5],
  ["textMuted", "background", 3],
  ["textMuted", "backgroundPanel", 3],
  ["textMuted", "backgroundElement", 3],
  ["textMuted", "backgroundMenu", 3],
  ["syntaxComment", "background", 3],
  ["syntaxComment", "backgroundPanel", 3],
  ["syntaxKeyword", "background", 4.5],
  ["syntaxString", "background", 4.5],
  ["syntaxFunction", "background", 4.5],
  ["syntaxNumber", "background", 4.5],
  ["syntaxType", "background", 4.5],
  ["syntaxVariable", "background", 4.5],
  ["syntaxOperator", "background", 4.5],
  ["syntaxPunctuation", "background", 4.5],
  ["markdownText", "background", 4.5],
  ["markdownHeading", "background", 3],
  ["markdownLink", "background", 3],
  ["markdownCode", "backgroundElement", 4.5],
  ["markdownCodeBlock", "backgroundPanel", 4.5],
  ["diffAdded", "diffAddedBg", 3],
  ["diffRemoved", "diffRemovedBg", 3],
  ["diffContext", "diffContextBg", 3],
  ["text", "diffAddedBg", 4.5],
  ["text", "diffRemovedBg", 4.5],
  ["error", "background", 3],
  ["success", "background", 3],
  ["warning", "background", 3],
  ["info", "background", 3],
  ["secondary", "background", 3],
  ["primary", "background", 3],
  ["accent", "background", 3],
  ["border", "background", 1.3],
  ["borderActive", "background", 2],
  ["selectedListItemText", "primary", 3],
]

function luminance(c: RGBA) {
  const f = (v: number) => (v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4))
  return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b)
}

function contrast(a: RGBA, b: RGBA) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x)
  return (hi + 0.05) / (lo + 0.05)
}

function solid(theme: ReturnType<typeof resolveTheme>, key: string) {
  const value = Reflect.get(theme, key)
  return value instanceof RGBA && value.a >= 0.99 ? value : undefined
}

test("dark theme variants clear contrast floors", () => {
  const failures: string[] = []
  for (const [name, json] of Object.entries(DEFAULT_THEMES)) {
    const theme = resolveTheme(json, "dark")
    for (const [fg, bg, floor] of pairs) {
      const foreground = solid(theme, fg)
      const ground = solid(theme, bg)
      if (!foreground || !ground) continue
      const value = contrast(foreground, ground)
      if (value < floor) failures.push(`${name} ${fg}/${bg} ${value.toFixed(2)}<${floor}`)
    }
  }
  expect(failures).toEqual([])
})
