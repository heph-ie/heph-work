import type { AgentProfile, ExplicitDelegationTarget } from "@heph/protocol"
import {
  hasControlChar,
  isSafeMarkdownUrl,
  MarkdownFileLink,
  type MarkdownLabels,
  renderMarkdown as render,
} from "@heph/ui"
import { ChevronDown, FileText } from "lucide-react"
import { type ReactNode, useState } from "react"
import { AgentAvatar } from "../primitives/AgentAvatar.js"
import { AgentIcon } from "../primitives/AgentIcon.js"
import {
  SlashCommandPill,
  type SlashSource,
} from "../primitives/SlashCommandPill.js"
import { dispatchOpenWorkspaceFile } from "./ui-events.js"

export { type MarkdownLabels, stripMarkdown } from "@heph/ui"

export interface MarkdownOptions extends MarkdownLabels {
  slashCommand?: { name: string; source: SlashSource }
  delegationTargets?: readonly ExplicitDelegationTarget[]
  labels?: MarkdownLabels
  basePath?: string
  onOpenImage?: (src: string, alt: string) => void
  onLocalImage?: (path: string) => void
}

export function resolveImageSrc(rawSrc: string, basePath?: string) {
  const url = rawSrc
    .trim()
    .replace(/\s+"[^"]*"$/, "")
    .replace(/^<(.+)>$/, "$1")
  if (!url || hasControlChar(url)) return null
  if (/^https?:\/\//i.test(url) && isSafeMarkdownUrl(url)) return { src: url }
  let path = url.split(/[?#]/)[0]
  if (/^file:\/\//i.test(path)) {
    path = parseLocalFileUrl(path) ?? ""
  } else if (!path.startsWith("/")) {
    if (
      !basePath?.startsWith("/") ||
      /^[a-z][\w+.-]*:/i.test(path) ||
      path.split("/").includes("..")
    )
      return null
    path = `${basePath}/${path}`
  }
  if (!/\.(png|jpe?g|webp|gif|avif)$/i.test(path)) return null
  const segments: string[] = []
  for (const part of path.split("/")) {
    if (part === "..") segments.pop()
    else if (part && part !== ".") segments.push(part)
  }
  const localPath = `/${segments.join("/")}`
  return {
    src: `/api/local-image?path=${encodeURIComponent(localPath)}`,
    localPath,
  }
}

export function MarkdownImage({
  src,
  alt,
  localPath,
  onOpenImage,
  compact = false,
}: {
  src: string
  alt: string
  localPath?: string
  onOpenImage?: MarkdownOptions["onOpenImage"]
  compact?: boolean
}) {
  const [failed, setFailed] = useState(false)
  const path = localPath ?? src
  const label = alt || path.split("/").pop() || path
  if (failed)
    return (
      <MarkdownFileLink
        onOpenFile={dispatchOpenWorkspaceFile}
        label={label}
        path={path}
      />
    )
  return (
    <figure className="my-2 inline-block max-w-full">
      <button
        type="button"
        aria-label={label}
        onClick={() => onOpenImage?.(src, alt)}
        className="group block max-w-full cursor-zoom-in overflow-hidden rounded-[10px] border border-hairline bg-tray text-left transition-colors hover:border-border-strong"
      >
        <img
          src={src}
          alt={alt}
          loading="lazy"
          onError={() => setFailed(true)}
          className={`block max-w-full object-contain ${compact ? "max-h-[220px]" : "max-h-[420px]"}`}
        />
        {alt && !compact && (
          <span className="block truncate px-3 py-1 text-xs text-ink-muted">
            {alt}
          </span>
        )}
      </button>
    </figure>
  )
}

function parseLocalFileUrl(url: string): string | null {
  const trimmed = url.trim()
  if (trimmed === "" || hasControlChar(trimmed)) {
    return null
  }
  if (!trimmed.toLowerCase().startsWith("file://")) {
    return null
  }
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== "file:" || parsed.pathname.length === 0) {
      return null
    }
    let decodedPath: string
    try {
      decodedPath = decodeURIComponent(parsed.pathname)
    } catch {
      decodedPath = parsed.pathname
    }
    return parsed.hash ? `${decodedPath}${parsed.hash}` : decodedPath
  } catch {
    return null
  }
}

function workspaceLink(url: string) {
  if (/^file:\/\//i.test(url)) return parseLocalFileUrl(url)
  if (/^(?:[a-z][\w+.-]*:|\/\/|#|\?)/i.test(url) || hasControlChar(url))
    return null
  try {
    return decodeURIComponent(url.replace(/^\.\//, ""))
  } catch {
    return null
  }
}

function QuotedReferenceCard({ lines }: { lines: string[] }) {
  const [expanded, setExpanded] = useState(false)
  return (
    <div className="my-2 overflow-hidden rounded-[10px] border border-hairline bg-subtle/70">
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((open) => !open)}
        className="flex w-full cursor-pointer items-center gap-2 px-3 py-2 text-left text-[12.5px] text-ink-secondary transition-colors hover:bg-hover"
      >
        <FileText aria-hidden size={14} className="shrink-0 text-ink-muted" />
        <span className="min-w-0 flex-1 truncate font-medium">
          {lines[0]?.trim() || "…"}
        </span>
        <ChevronDown
          aria-hidden
          size={14}
          className={`shrink-0 text-ink-muted transition-transform ${expanded ? "rotate-180" : ""}`}
        />
      </button>
      {expanded && (
        <div className="max-h-[260px] overflow-auto whitespace-pre-wrap border-t border-hairline px-3 py-2.5 font-mono text-[12px] text-ink-secondary">
          {lines.slice(1).join("\n")}
        </div>
      )}
    </div>
  )
}

const MENTION_CHIP_TONES = [
  { bg: "var(--accent-soft)", fg: "var(--accent-text)" },
  { bg: "var(--status-run-bg)", fg: "var(--status-run-fg)" },
  { bg: "var(--status-done-bg)", fg: "var(--status-done-fg)" },
  { bg: "var(--status-warn-bg)", fg: "var(--status-warn-fg)" },
] as const

function toneForAgent(providerId: string): { bg: string; fg: string } {
  let hash = 0
  for (let i = 0; i < providerId.length; i += 1) {
    hash = (hash * 31 + providerId.charCodeAt(i)) | 0
  }
  return MENTION_CHIP_TONES[Math.abs(hash) % MENTION_CHIP_TONES.length]
}

export function renderMarkdown(
  text: string,
  agents: readonly AgentProfile[],
  keyPrefix = "md",
  options: MarkdownOptions = {},
): ReactNode[] {
  const targets = options.delegationTargets ?? []
  return render(
    text,
    {
      leadingToken: options.slashCommand && {
        text: `/${options.slashCommand.name}`,
        node: <SlashCommandPill {...options.slashCommand} />,
      },
      labels: options.labels ?? options,
      resolveFile: workspaceLink,
      onOpenFile: dispatchOpenWorkspaceFile,
      renderQuote: (lines, key) => (
        <QuotedReferenceCard key={key} lines={lines} />
      ),
      renderImage: (url, alt, key) => {
        const resolved = resolveImageSrc(url, options.basePath)
        if (!resolved) return null
        if (resolved.localPath) options.onLocalImage?.(resolved.localPath)
        return (
          <MarkdownImage
            key={key + resolved.src}
            {...resolved}
            alt={alt}
            onOpenImage={options.onOpenImage}
          />
        )
      },
      mentionTokens: text.includes("@")
        ? [
            ...targets.map((target) => target.label ?? ""),
            ...agents.map((agent) => agent.name),
          ]
        : undefined,
      renderMention: (name, key) => {
        const token = name.toLowerCase()
        const target = targets.find(
          (item) => item.label?.toLowerCase() === token,
        )
        const matched =
          target?.kind === "engine"
            ? {
                kind: "engine" as const,
                name: target.label ?? name,
                providerId: target.providerId,
              }
            : agents.find((agent) =>
                target
                  ? agent.id === target.agentProfileId
                  : agent.name.toLowerCase() === token,
              )
        if (!matched) return null
        const tone = toneForAgent(matched.providerId)
        return (
          <span
            className="inline-flex items-center gap-1 rounded-[5px] py-[1px] pl-1 pr-1.5 align-[-2px] text-[12px] font-medium"
            data-mention-kind={matched.kind}
            data-provider-id={matched.providerId}
            key={key}
            style={{ background: tone.bg, color: tone.fg }}
          >
            {matched.kind === "engine" ? (
              <AgentIcon
                agentId={matched.providerId}
                label={matched.name}
                size={13}
              />
            ) : (
              <AgentAvatar {...matched} size="xs" />
            )}
            {matched.name}
          </span>
        )
      },
    },
    keyPrefix,
  )
}
