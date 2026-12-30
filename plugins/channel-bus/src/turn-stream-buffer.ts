import { isDeepStrictEqual } from "node:util"
import type { TurnEventInput } from "@core/acp-runtime"
import { streamFragment } from "@heph/store"

const MAX_BYTES = 16 * 1024
const MAX_DELAY_MS = 75

interface Batch {
  event: TurnEventInput
  fragment: NonNullable<ReturnType<typeof streamFragment>>
  bytes: number
  text: string
  timer?: ReturnType<typeof setTimeout>
}

/** One independent stream per ACP prompt. The deadline starts at its first byte. */
export class TurnStreamBuffer {
  private batch?: Batch
  private disposed = false

  constructor(private readonly append: (event: TurnEventInput) => void) {}

  push(event: TurnEventInput) {
    if (this.disposed) return
    if (this.batch && !this.batch.timer) this.flush()
    const fragment = streamFragment(event.kind, event.payload)
    if (!fragment) {
      this.flush()
      this.append(event)
      return
    }

    const bytes = Buffer.byteLength(fragment.text)
    const batch = this.batch
    if (
      batch &&
      batch.event.kind === event.kind &&
      batch.event.parentId === event.parentId &&
      isDeepStrictEqual(batch.fragment.metadata, fragment.metadata)
    ) {
      batch.text += fragment.text
      batch.bytes += bytes
      if (batch.bytes >= MAX_BYTES) this.flush()
      return
    }

    this.flush()
    if (bytes >= MAX_BYTES) {
      this.append(event)
      return
    }
    const timer = setTimeout(() => {
      try {
        this.flush()
      } catch {
        // A failed timer write stays pending for the next synchronous
        // boundary, where the ACP caller can handle a persistent failure.
      }
    }, MAX_DELAY_MS)
    timer.unref?.()
    this.batch = { event, fragment, bytes, text: fragment.text, timer }
  }

  peek(): TurnEventInput | undefined {
    const batch = this.batch
    if (batch)
      return { ...batch.event, payload: batch.fragment.withText(batch.text) }
  }

  clear() {
    if (this.batch?.timer) clearTimeout(this.batch.timer)
    this.batch = undefined
  }

  flush() {
    const event = this.peek()
    const batch = this.batch
    if (!event || !batch) return
    this.clear()
    try {
      this.append(event)
    } catch (error) {
      this.batch = { ...batch, timer: undefined }
      throw error
    }
  }

  dispose() {
    this.disposed = true
    this.flush()
  }
}
