import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import type { RuntimeStreamInput } from "./types"

/**
 * Stage image attachments to temp files for CLI adapters.
 *
 * Returns staged file paths plus created temp files (caller deletes) and a
 * skipped count for non-image / non-storable attachments (caller warns).
 */
export async function stageImages(attachments: RuntimeStreamInput["attachments"]): Promise<{
  paths: string[]
  created: string[]
  skipped: number
}> {
  const paths: string[] = []
  const created: string[] = []
  let skipped = 0
  for (const attachment of attachments ?? []) {
    if (!attachment.mime.startsWith("image/")) {
      skipped += 1
      continue
    }
    if (attachment.data instanceof URL && attachment.data.protocol === "file:") {
      paths.push(fileURLToPath(attachment.data))
      continue
    }
    const extension = path.extname(attachment.filename ?? "") || `.${attachment.mime.slice("image/".length)}`
    const file = path.join(tmpdir(), `openaxe-runtime-${crypto.randomUUID()}${extension}`)
    if (attachment.data instanceof URL) {
      skipped += 1
      continue
    }
    if (typeof attachment.data === "string" && attachment.data.startsWith("data:") && attachment.data.indexOf(",") === -1) {
      skipped += 1
      continue
    }
    const data =
      typeof attachment.data === "string" && attachment.data.startsWith("data:")
        ? Buffer.from(attachment.data.slice(attachment.data.indexOf(",") + 1), "base64")
        : typeof attachment.data === "string"
          ? Buffer.from(attachment.data, "base64")
          : attachment.data
    await Bun.write(file, data)
    paths.push(file)
    created.push(file)
  }
  return { paths, created, skipped }
}
