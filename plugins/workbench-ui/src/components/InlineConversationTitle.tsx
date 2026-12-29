import type { Channel, Thread } from "@heph/protocol"
import { Input } from "@heph/ui"
import { useRef, useState } from "react"
import { useApp } from "../app-context.js"
import { upsertEntity } from "../lib/project-helpers.js"

function focusName(input: HTMLInputElement | null) {
  input?.select()
}

export function InlineRenameInput({
  title,
  label,
  className,
  onFinish,
}: {
  title: string
  label: string
  className: string
  onFinish: (name?: string) => void
}) {
  const [initial] = useState(title)
  const finished = useRef(false)
  function finish(value?: string) {
    if (finished.current) return
    finished.current = true
    const name = value?.trim()
    // An untouched draft must not overwrite a title changed during editing.
    onFinish(
      name && name !== initial.trim() && name !== title.trim()
        ? name
        : undefined,
    )
  }
  return (
    <Input
      size="sm"
      ref={focusName}
      className={className}
      aria-label={label}
      defaultValue={initial}
      onBlur={(event) => finish(event.currentTarget.value)}
      onKeyDown={(event) => {
        if (event.key !== "Escape" && event.key !== "Enter") return
        event.preventDefault()
        event.stopPropagation()
        finish(event.key === "Enter" ? event.currentTarget.value : undefined)
      }}
    />
  )
}

export function InlineConversationTitle({
  title,
  channelId,
  threadId,
}: {
  title: string
  channelId: string
  threadId?: string
}) {
  const { client, t, stores, toast } = useApp()
  const label = threadId ? t.renameThread : t.renameConversation
  const [editing, setEditing] = useState(false)
  const [saving, setSaving] = useState(false)
  async function finish(name?: string) {
    setEditing(false)
    if (!name) return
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
  return editing ? (
    <InlineRenameInput
      title={title}
      label={label}
      className="app-no-drag max-w-56"
      onFinish={finish}
    />
  ) : (
    <button
      type="button"
      className="app-no-drag min-w-0 cursor-text truncate rounded px-1 font-semibold text-ink-primary hover:bg-hover"
      title={label}
      aria-label={label}
      disabled={saving}
      onClick={() => setEditing(true)}
    >
      {title}
    </button>
  )
}
