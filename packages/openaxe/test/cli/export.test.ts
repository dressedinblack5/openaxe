import { describe, expect, test } from "bun:test"
import { renderMarkdown } from "@/cli/cmd/export"

describe("export markdown", () => {
  test("renders user, assistant, reasoning and tool parts", () => {
    const text = renderMarkdown({
      info: { id: "ses_1", title: "Demo", time: { created: 0, updated: 1 } },
      messages: [
        { info: { role: "user" }, parts: [{ type: "text", text: "Hello" }, { type: "text", text: "hidden", synthetic: true }] },
        {
          info: { role: "assistant" },
          parts: [
            { type: "reasoning", text: "think" },
            { type: "text", text: "Hi there" },
            { type: "tool", tool: "bash", state: { status: "completed", input: { command: "ls" }, output: "ok" } },
          ],
        },
      ],
    })
    expect(text).toContain("# Demo")
    expect(text).toContain("**Session ID:** ses_1")
    expect(text).toContain("## User\n\nHello")
    expect(text).not.toContain("hidden")
    expect(text).toContain("## Assistant")
    expect(text).toContain("_Thinking:_\n\nthink")
    expect(text).toContain("**Tool: bash**")
    expect(text).toContain('"command": "ls"')
    expect(text).toContain("ok")
  })
})
