import { describe, expect, test } from "bun:test"
import { formatContext, sortModelOptions } from "../../../../src/component/dialog-model"

describe("sortModelOptions", () => {
  test("orders provider-scoped model choices by newest release first", () => {
    const sorted = sortModelOptions(
      [
        { title: "GPT 5.2", releaseDate: "2025-12-11" },
        { title: "GPT 5.4", releaseDate: "2026-03-05" },
        { title: "GPT 5.1", releaseDate: "2025-11-13" },
      ],
      true,
    )

    expect(sorted.map((model) => model.title)).toEqual(["GPT 5.4", "GPT 5.2", "GPT 5.1"])
  })

  test("orders regular model choices free-first and then newest-first", () => {
    const sorted = sortModelOptions(
      [
        { title: "GLM 5", releaseDate: "2025-07-28" },
        { title: "GLM 5.1", releaseDate: "2025-12-09" },
        { title: "GLM 5.2", releaseDate: "2026-02-16" },
        { title: "Free old", releaseDate: "2024-01-01", free: true },
        { title: "Free new", releaseDate: "2025-01-01", free: true },
      ],
      false,
    )

    expect(sorted.map((model) => model.title)).toEqual(["Free new", "Free old", "GLM 5.2", "GLM 5.1", "GLM 5"])
  })

  test("keeps free models first when footer shows a context cap", () => {
    const sorted = sortModelOptions(
      [
        { title: "Paid", releaseDate: "2026-01-01", footer: "1M" },
        { title: "Free", releaseDate: "2025-01-01", footer: "200K", free: true },
      ],
      false,
    )

    expect(sorted.map((model) => model.title)).toEqual(["Free", "Paid"])
  })
})

describe("formatContext", () => {
  test("formats context limits compactly and hides missing values", () => {
    expect(formatContext(128000)).toBe("128K")
    expect(formatContext(200000)).toBe("200K")
    expect(formatContext(999949)).toBe("999.9K")
    expect(formatContext(999999)).toBe("1M")
    expect(formatContext(1000000)).toBe("1M")
    expect(formatContext(0)).toBeUndefined()
    expect(formatContext(undefined)).toBeUndefined()
  })
})
