import type { ComposerContextInput } from "@heph/plugin-sdk/client"
import type { DraftContext } from "./useComposerDraft.js"
export const workspaceFileType = "application/x-heph-workspace-file"

export function acceptsDrop(data: DataTransfer) {
  return (
    data.types?.includes(workspaceFileType) ||
    data.types?.includes("Files") ||
    data.files?.length
  )
}

export async function readDroppedText(file: File) {
  if (file.size > 256 * 1024) throw Error("File too large")
  const bytes = await new Promise<ArrayBuffer>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result as ArrayBuffer)
    reader.onerror = reader.onabort = reject
    reader.readAsArrayBuffer(file)
  })
  // Reject embedded control bytes even when the data is valid UTF-8.
  if (
    new Uint8Array(bytes).some(
      (byte) => byte < 32 && byte !== 9 && byte !== 10 && byte !== 13,
    )
  ) {
    throw Error("Binary file")
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes)
}

export function isContextInput(value: unknown): value is ComposerContextInput {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const { title, subtitle, kind, text, note, files, target, submit } =
    value as Partial<ComposerContextInput>
  return (
    typeof title === "string" &&
    title.trim() !== "" &&
    (note === undefined || typeof note === "string") &&
    (subtitle === undefined || typeof subtitle === "string") &&
    (kind === undefined ||
      ["element", "pdf", "file", "generic"].includes(kind)) &&
    (submit === undefined || typeof submit === "boolean") &&
    typeof text === "string" &&
    text.trim() !== "" &&
    (files === undefined ||
      (Array.isArray(files) &&
        Array.from(files).every((file) => file instanceof File))) &&
    (target === undefined ||
      (target !== null &&
        typeof target === "object" &&
        !Array.isArray(target) &&
        typeof target.workspaceId === "string" &&
        target.workspaceId.trim() !== "" &&
        (target.threadId === undefined ||
          (typeof target.threadId === "string" &&
            target.threadId.trim() !== ""))))
  )
}

export function draftContext(
  id: string,
  payload: ComposerContextInput,
): DraftContext {
  const { title, subtitle, kind, text } = payload
  let note = payload.note?.trim()
  // Older element selections prepend the annotation to the first heading.
  if (!note && kind === "element" && !text.startsWith("## Picked element")) {
    const heading = text.search(/\n\n## Picked elements?\n/)
    if (heading > 0) note = text.slice(0, heading).trim()
  }
  const metadata =
    note && text.startsWith(`${note}\n\n`) ? text.slice(note.length + 2) : text
  return { id, title, subtitle, kind, note, text: metadata }
}

function quoteContext({ title, text }: DraftContext) {
  // Keep embedded Markdown and @mentions inside the reference, including in the title.
  const content = `${title}\n${text}`
  let length = 3
  for (const run of content.matchAll(/`+/g))
    length = Math.max(length, run[0].length + 1)
  const fence = "`".repeat(length)
  return `${fence}quoted_reference\n${content}\n${fence}`
}

export function composeMessage(trimmed: string, contexts: DraftContext[]) {
  const notes = new Set(
    contexts.flatMap(({ note }) =>
      note && !trimmed.includes(note) ? [note] : [],
    ),
  )
  return [trimmed, ...notes, ...contexts.map(quoteContext)]
    .filter(Boolean)
    .join("\n\n")
}
