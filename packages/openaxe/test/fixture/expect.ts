import { expect } from "bun:test"

export async function expectRejects(promise: Promise<unknown>, expected?: string | RegExp) {
  const error = await promise.then(
    () => undefined,
    (cause: unknown) => cause,
  )
  if (!(error instanceof Error)) throw new Error("Expected promise to reject with an Error")
  if (typeof expected === "string") expect(error.message).toContain(expected)
  if (expected instanceof RegExp) expect(error.message).toMatch(expected)
}
