import type { AgentProfile, ArtifactRef, Message } from "@heph/protocol"
import { memo, useLayoutEffect, useRef, useState } from "react"
import { useApp } from "../app-context.js"
import { type MarkdownOptions, renderMarkdown } from "../lib/markdown.js"
import { formatClockTime } from "../lib/preferences.js"
import type { SlashSource } from "../primitives/SlashCommandPill.js"
import {
  CopyMessage,
  CreateTask,
  FillComposer,
  MessageActions,
  RetryMessage,
} from "./MessageActions.js"
import { imageAttachments } from "./MessageContent.js"

export const HumanMessageRow = memo(function HumanMessageRow({
  slashName,
  slashSource,
  workspaceId,
  channelId,
  markdownOptions,
  artifacts,
  message,
  agents,
}: {
  workspaceId?: string
  channelId?: string
  markdownOptions: MarkdownOptions
  artifacts: readonly ArtifactRef[]
  slashName?: string
  slashSource?: SlashSource
  message: Message
  agents: readonly AgentProfile[]
}) {
  const { preferences, t } = useApp()
  const inner = useRef<HTMLDivElement>(null)
  const [tall, setTall] = useState(false)
  const [expanded, setExpanded] = useState(false)
  useLayoutEffect(() => {
    const node = inner.current
    if (!node) return
    const measure = () => setTall(node.scrollHeight > 220)
    measure()
    if (typeof ResizeObserver === "undefined") return
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    return () => observer.disconnect()
  }, [])
  const seen = new Set<string>()
  const renderedBody = renderMarkdown(message.body, agents, message.id, {
    ...markdownOptions,
    slashCommand:
      slashSource && slashName
        ? { name: slashName, source: slashSource }
        : undefined,
    delegationTargets: message.delegationTargets,
    onLocalImage: (path) => seen.add(path),
  })
  const images = imageAttachments(markdownOptions, artifacts, seen, message)
  return (
    <div
      className="group/message @container flex flex-row-reverse items-center gap-2 [@media(hover:none)]:flex-col [@media(hover:none)]:items-end [@media(hover:none)]:gap-1"
      data-testid={`human-msg-${message.id}`}
    >
      <div className="min-w-0 max-w-[78%] rounded-sheet bg-bubble px-[15px] py-[10px] text-body leading-[1.6] text-ink-primary">
        <div
          className={
            expanded
              ? undefined
              : `max-h-[220px] overflow-hidden ${tall ? "[mask-image:linear-gradient(black_75%,transparent)]" : ""}`
          }
        >
          <div ref={inner} className="whitespace-pre-wrap break-words">
            {renderedBody}
          </div>
        </div>
        {tall && (
          <button
            type="button"
            aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}
            className="mt-1 cursor-pointer text-label text-ink-muted hover:text-ink-primary"
          >
            {expanded ? t.showLess : t.showMore}
          </button>
        )}
        {images.length > 0 && (
          <div className="mt-2 flex flex-wrap gap-2">{images}</div>
        )}
      </div>
      <MessageActions>
        <CopyMessage id={message.id} text={message.body} />
        {message.body.trim() && <FillComposer message={message} />}
        <RetryMessage message={message} />
        <CreateTask
          body={message.body}
          workspaceId={workspaceId}
          channelId={channelId}
          threadId={message.threadId}
        />
        <time dateTime={message.createdAt}>
          {formatClockTime(message.createdAt, preferences.timeFormat)}
        </time>
      </MessageActions>
    </div>
  )
})
