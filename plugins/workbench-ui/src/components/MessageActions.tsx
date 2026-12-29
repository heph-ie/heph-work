import type { Message } from "@heph/protocol"
import {
  Check,
  Copy,
  CopyPlus,
  ListPlus,
  RotateCw,
  TextCursorInput,
} from "lucide-react"
import {
  type ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react"
import { useApp } from "../app-context.js"
import { dispatchInsertComposerQuote } from "../lib/ui-events.js"
import { Button } from "../primitives/Button.js"

const actionClass =
  "inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-[6px] text-ink-muted transition-colors motion-reduce:transition-none hover:bg-hover hover:text-ink-primary disabled:cursor-default disabled:opacity-50"

export function MessageActions({
  persistent,
  children,
}: {
  persistent?: boolean
  children: ReactNode
}) {
  // Reserve a slot beside the heading or bubble. Hover and keyboard focus
  // never push the next line down or cover it. Touch actions stay visible.
  const placement = persistent
    ? "-ml-1.5 flex-wrap opacity-100"
    : "shrink-0 opacity-0 transition-opacity duration-150 group-hover/message:opacity-100 focus-within:opacity-100 motion-reduce:transition-none [@media(hover:none)]:opacity-100 @max-md:gap-0 @max-md:[&_time]:sr-only"
  return (
    <div
      className={`flex max-w-full items-center gap-1.5 text-[11.5px] text-ink-muted ${placement}`}
    >
      {children}
    </div>
  )
}

export function CopyMessage({
  id,
  text,
  kind = "message",
}: {
  id: string
  text: string | (() => string)
  kind?: "message" | "answer" | "turn"
}) {
  const { t, toast } = useApp()
  const [copied, setCopied] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => () => clearTimeout(timer.current), [])
  const label = copied
    ? t.copied
    : kind === "answer"
      ? t.copyAnswer
      : kind === "turn"
        ? t.copyFullTurn
        : t.copy
  const Icon = copied ? Check : kind === "turn" ? CopyPlus : Copy
  async function copy() {
    try {
      await navigator.clipboard.writeText(
        typeof text === "function" ? text() : text,
      )
      setCopied(true)
      clearTimeout(timer.current)
      timer.current = setTimeout(() => setCopied(false), 1500)
    } catch {
      toast.show({ title: t.copyFailed, tone: "fail" })
    }
  }
  return (
    <button
      type="button"
      className={actionClass}
      aria-label={label}
      title={label}
      data-testid={kind === "turn" ? `copy-turn-${id}` : `copy-msg-${id}`}
      onClick={copy}
    >
      <Icon aria-hidden size={13} />
    </button>
  )
}

export function FillComposer({ message }: { message: Message }) {
  const { t } = useApp()
  return (
    <button
      type="button"
      className={actionClass}
      aria-label={t.fillComposer}
      title={t.fillComposer}
      onClick={() =>
        dispatchInsertComposerQuote(message.body, message.threadId)
      }
    >
      <TextCursorInput aria-hidden size={13} />
    </button>
  )
}

export function RetryMessage({
  message,
  failedTurnId,
}: {
  message: Message
  failedTurnId?: string
}) {
  const { client, t, toast } = useApp()
  const [pending, setPending] = useState(false)
  async function retry() {
    if (pending) return
    setPending(true)
    try {
      const result = await client.call<{
        outcome: string
        delivery?: { status: string }
      }>("channels.postHumanMessage", {
        threadId: message.threadId,
        body: message.body,
        deliveryMode: "auto",
        ...(message.delegationTargets?.length
          ? { delegationTargets: message.delegationTargets }
          : {}),
        ...(message.artifactIds?.length
          ? { attachmentArtifactIds: message.artifactIds }
          : {}),
      })
      if (result?.outcome === "queued") {
        toast.show({
          title:
            result.delivery?.status === "paused" ? t.queuePaused : t.queued,
        })
      }
    } catch (error) {
      toast.show({
        title:
          error instanceof Error && error.message
            ? error.message
            : t.requestFailed,
        tone: "fail",
      })
    } finally {
      setPending(false)
    }
  }
  return failedTurnId ? (
    <Button
      data-testid={`turn-retry-${failedTurnId}`}
      loading={pending}
      onClick={retry}
      size="sm"
      title={t.retryAsNewTurn}
      variant="secondary"
    >
      {t.retry}
    </Button>
  ) : (
    <button
      aria-label={t.retryAsNewTurn}
      title={t.retryAsNewTurn}
      className={actionClass}
      type="button"
      disabled={pending}
      onClick={retry}
    >
      <RotateCw aria-hidden size={13} />
    </button>
  )
}

export function CreateTask({
  body,
  workspaceId,
  channelId,
  threadId,
}: {
  body: string
  workspaceId?: string
  channelId?: string
  threadId: string
}) {
  const { t, ui, toast } = useApp()
  const available = useSyncExternalStore(
    useCallback((notify) => ui?.subscribe(notify) ?? (() => {}), [ui]),
    () => ui?.actions.hasAction("todos.openCreateModal"),
  )
  if (!available || !ui || !workspaceId || !body.trim()) return null
  return (
    <button
      type="button"
      aria-label={t.createTask}
      title={t.createTask}
      className={actionClass}
      onClick={() => {
        const excerpt = body.trim().slice(0, 2000)
        void ui.actions
          .invoke("todos.openCreateModal", {
            title: excerpt.split("\n", 1)[0]?.trim().slice(0, 80),
            prompt: excerpt,
            workspaceId,
            sourceChannelId: channelId,
            sourceThreadId: threadId,
          })
          .catch((error) => toast.show({ title: String(error), tone: "fail" }))
      }}
    >
      <ListPlus aria-hidden size={13} />
    </button>
  )
}
