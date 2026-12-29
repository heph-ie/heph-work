import type { Channel, Thread } from "@heph/protocol"
import { Input } from "@heph/ui"
import { useRef, useState } from "react"
import { useApp } from "../app-context.js"
import { upsertEntity } from "../lib/project-helpers.js"

export function InlineConversationTitle({
  title,
  channelId,
  threadId,
}: {
  title: string
  channelId: string
  threadId?: string
}) {
  const { client, locale, stores, toast } = useApp()
  const zh = locale === "zh-CN"
  const label = threadId
    ? zh
      ? "重命名子线程"
      : "Rename thread"
    : zh
      ? "重命名对话"
      : "Rename conversation"
  const [draft, setDraft] = useState<string>()
  const [saving, setSaving] = useState(false)
  const editing = useRef(false)
  async function finish(commit: boolean) {
    if (!editing.current) return
    editing.current = false
    const name = draft?.trim()
    setDraft(undefined)
    if (!commit || !name || name === title) return
    setSaving(true)
    try {
      if (threadId) {
        const updated = await client.call<Thread>("thread.rename", {
          threadId,
          title: name,
        })
        stores.thread.set((prev) => upsertEntity(prev, updated))
      } else {
        const updated = await client.call<Channel>("channel.rename", {
          channelId,
          name,
        })
        stores.channel.set((prev) => upsertEntity(prev, updated))
      }
    } catch (error) {
      toast.show({ title: String(error), tone: "fail" })
    } finally {
      setSaving(false)
    }
  }
  return draft === undefined ? (
    <button
      type="button"
      className="app-no-drag min-w-0 cursor-text truncate rounded px-1 font-semibold text-ink-primary hover:bg-hover"
      title={label}
      aria-label={label}
      disabled={saving}
      onClick={() => {
        editing.current = true
        setDraft(title)
      }}
    >
      {title}
    </button>
  ) : (
    <Input
      size="sm"
      className="app-no-drag max-w-56"
      aria-label={label}
      ref={(node) => {
        if (node && node !== document.activeElement) node.select()
      }}
      value={draft}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={() => void finish(true)}
      onKeyDown={(e) => {
        if (e.key === "Escape" || e.key === "Enter") {
          e.preventDefault()
          e.stopPropagation()
          void finish(e.key === "Enter")
        }
      }}
    />
  )
}
