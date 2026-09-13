import { describe, expect, test } from "bun:test"
import { codexBinaryCandidates, isBinaryNotFoundError } from "@/runtime/codex/binary"

describe("codexBinaryCandidates", () => {
  test("always includes bare codex", () => {
    const c = codexBinaryCandidates()
    expect(c).toContain("codex")
  })
  test("CODEX_BIN env override is first", () => {
    const prev = process.env.CODEX_BIN
    process.env.CODEX_BIN = "C:\\custom\\codex.exe"
    try {
      const c = codexBinaryCandidates()
      expect(c[0]).toBe("C:\\custom\\codex.exe")
    } finally {
      if (prev === undefined) delete process.env.CODEX_BIN
      else process.env.CODEX_BIN = prev
    }
  })
  test("isBinaryNotFoundError matches ENOENT and spawn messages", () => {
    expect(isBinaryNotFoundError(new Error("ENOENT: no such file"))).toBe(true)
    expect(isBinaryNotFoundError(new Error("spawn codex ENOENT"))).toBe(true)
    expect(isBinaryNotFoundError("not found")).toBe(true)
    expect(isBinaryNotFoundError(new Error("other"))).toBe(false)
  })
})
