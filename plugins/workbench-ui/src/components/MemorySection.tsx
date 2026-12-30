import {
  MemoryCategorySchema,
  type MemoryEntry,
  type MemoryScope,
} from "@heph/protocol"
import {
  Button,
  IconButton,
  Input,
  isImeCompositionKey,
  Select,
  Textarea,
  useConfirm,
} from "@heph/ui"
import { EyeOff, Pencil, Plus } from "lucide-react"
import { useState } from "react"
import { useApp } from "../app-context.js"
import { useStore } from "../hooks.js"
import { overviewLink, Section } from "./OverviewSection.js"
import { useOverviewAction } from "./useOverviewAction.js"

function focusTitle(input: HTMLInputElement | null) {
  input?.focus()
}

type Draft = Pick<MemoryEntry, "title" | "body" | "category"> & { id?: string }

export function MemorySection({
  scope,
  agentProfileId,
  workspaceId,
  enabled = scope === "project",
  onEnable,
}: {
  scope: MemoryScope
  agentProfileId?: string
  workspaceId?: string
  enabled?: boolean
  onEnable?: () => void | Promise<void>
}) {
  const { stores, client, toast, t } = useApp()
  const labels = t.memory
  const confirm = useConfirm()
  const { perform, isPending, report } = useOverviewAction()
  const [draft, setDraft] = useState<Draft>()
  const [expanded, setExpanded] = useState(false)
  const entries = useStore(stores.memories).filter(
    (item) =>
      item.scope === scope &&
      (scope === "bot"
        ? item.agentProfileId === agentProfileId
        : item.workspaceId === workspaceId),
  )
  const active = entries.filter((item) => item.status === "active")
  const forgotten = entries.filter((item) => item.status === "forgotten")
  const saving = isPending("save")

  async function save() {
    if (!draft?.title.trim() || !draft.body.trim()) return
    await client.call("memory.save", {
      scope,
      agentProfileId,
      workspaceId,
      ...draft,
      title: draft.title.trim(),
      body: draft.body.trim(),
    })
    setDraft(undefined)
  }
  async function forget(id: string) {
    await client.call("memory.forget", { id })
    toast.show({
      title: labels.removed,
      durationMs: 8000,
      action: {
        label: labels.undo,
        onClick: () => void client.call("memory.restore", { id }).catch(report),
      },
    })
  }
  async function remove({ id, title }: MemoryEntry) {
    if (
      await confirm({
        title: labels.confirm,
        description: title,
        tone: "danger",
        closeLabel: t.close,
        cancelLabel: t.cancel,
        confirmLabel: labels.delete,
      })
    )
      await client.call("memory.delete", { id })
  }
  return (
    <Section
      title={labels[scope]}
      count={active.length}
      action={
        enabled && (
          <IconButton
            variant="ghost"
            size="icon-sm"
            data-testid={`memory-${scope}-add`}
            title={labels.add}
            aria-label={labels.add}
            disabled={!!draft}
            onClick={(event) => {
              event.currentTarget.closest("details")?.setAttribute("open", "")
              setDraft({ title: "", body: "", category: "fact" })
            }}
          >
            <Plus size={14} aria-hidden />
          </IconButton>
        )
      }
    >
      {!enabled ? (
        <div className="flex items-center justify-between text-ink-muted">
          {labels.disabled}
          {onEnable && (
            <Button
              size="sm"
              variant="ghost"
              disabled={isPending("enable")}
              onClick={() => perform("enable", async () => onEnable())}
            >
              {labels.enable}
            </Button>
          )}
        </div>
      ) : (
        !draft &&
        !active.length && <p className="text-ink-muted">{labels.empty}</p>
      )}
      {draft && (
        <form
          className="space-y-2 py-2"
          onKeyDownCapture={(event) => {
            if (
              (event.key === "Enter" ||
                event.code === "Enter" ||
                event.code === "NumpadEnter") &&
              isImeCompositionKey(event)
            )
              event.preventDefault()
          }}
          onSubmit={(event) => {
            event.preventDefault()
            perform("save", save)
          }}
        >
          <Input
            ref={focusTitle}
            data-testid="memory-title"
            aria-label={labels.title}
            placeholder={labels.title}
            maxLength={160}
            disabled={saving}
            value={draft.title}
            onChange={(event) =>
              setDraft({ ...draft, title: event.target.value })
            }
          />
          <Textarea
            data-testid="memory-body"
            aria-label={labels.body}
            placeholder={labels.body}
            maxLength={2000}
            disabled={saving}
            rows={3}
            value={draft.body}
            onChange={(event) =>
              setDraft({ ...draft, body: event.target.value })
            }
          />
          <div className="flex flex-wrap items-center gap-1">
            <Select
              ariaLabel={labels.category}
              value={draft.category}
              disabled={saving}
              size="sm"
              options={MemoryCategorySchema.options.map((value) => ({
                value,
                label: labels[value],
              }))}
              onChange={(category) => setDraft({ ...draft, category })}
            />
            <Button
              size="sm"
              variant="ghost"
              className="ml-auto"
              disabled={saving}
              onClick={() => setDraft(undefined)}
            >
              {t.cancel}
            </Button>
            <Button
              size="sm"
              type="submit"
              loading={saving}
              data-testid="memory-save"
              disabled={!draft.title.trim() || !draft.body.trim()}
            >
              {t.save}
            </Button>
          </div>
        </form>
      )}
      {active.map(({ id, title, category, body }) => (
        <article key={id} className="py-1.5" data-testid={`memory-entry-${id}`}>
          <div className="flex items-center gap-1">
            <span className="shrink-0 rounded-full bg-subtle px-1.5">
              {labels[category]}
            </span>
            <h4
              className="flex-1 truncate font-medium text-ink-primary"
              title={title}
            >
              {title}
            </h4>
            <IconButton
              variant="ghost"
              size="icon-sm"
              title={labels.edit}
              aria-label={labels.edit}
              data-testid={`memory-edit-${id}`}
              disabled={!!draft || isPending(id)}
              onClick={() => setDraft({ id, title, body, category })}
            >
              <Pencil size={13} aria-hidden />
            </IconButton>
            <IconButton
              variant="ghost"
              size="icon-sm"
              title={labels.forget}
              aria-label={labels.forget}
              data-testid={`memory-forget-${id}`}
              disabled={draft?.id === id || isPending(id)}
              onClick={() => perform(id, () => forget(id))}
            >
              <EyeOff size={14} aria-hidden />
            </IconButton>
          </div>
          <p className="line-clamp-2 break-words" title={body}>
            {body}
          </p>
        </article>
      ))}
      {forgotten.length > 0 && (
        <button
          type="button"
          className={overviewLink}
          aria-expanded={expanded}
          data-testid="memory-forgotten"
          onClick={() => setExpanded(!expanded)}
        >
          {labels.forgotten} ({forgotten.length})
        </button>
      )}
      {expanded &&
        forgotten.map((entry) => (
          <div key={entry.id} className="flex items-center gap-1">
            <span className="flex-1 truncate text-ink-muted" title={entry.body}>
              {entry.title}
            </span>
            <Button
              size="sm"
              variant="ghost"
              disabled={isPending(entry.id)}
              data-testid={`memory-restore-${entry.id}`}
              onClick={() =>
                perform(entry.id, () =>
                  client.call("memory.restore", { id: entry.id }),
                )
              }
            >
              {labels.restore}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={isPending(entry.id)}
              onClick={() => perform(entry.id, () => remove(entry))}
            >
              {labels.delete}
            </Button>
          </div>
        ))}
    </Section>
  )
}
