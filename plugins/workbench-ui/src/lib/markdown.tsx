import type { AgentProfile } from "@heph/protocol"
import { ChevronDown, FileText } from "lucide-react"
import { type ReactNode, useEffect, useRef, useState } from "react"
import { AgentAvatar } from "../primitives/AgentAvatar.js"
import { dispatchOpenWorkspaceFile } from "./ui-events.js"

export interface MarkdownLabels {
  copy?: string
  copied?: string
}

export interface MarkdownOptions extends MarkdownLabels {
  labels?: MarkdownLabels
  basePath?: string
  onOpenImage?: (src: string, alt: string) => void
  onLocalImage?: (path: string) => void
}

const imagePattern = /!\[([^\]\n]*)\]\(([^)\n]+)\)/

export function resolveImageSrc(rawSrc: string, basePath?: string) {
  const url = rawSrc
    .trim()
    .replace(/\s+"[^"]*"$/, "")
    .replace(/^<(.+)>$/, "$1")
  if (!url || hasControlChar(url)) return null
  if (/^https?:\/\//i.test(url) && isSafeUrl(url)) return { src: url }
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
  if (failed) return <FileLinkChip label={label} path={path} />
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

const TABLE_SEPARATOR_RE = /^\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?$/

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) {
      return true
    }
  }
  return false
}

function isSafeUrl(url: string): boolean {
  const trimmed = url.trim()
  if (trimmed === "" || hasControlChar(trimmed)) {
    return false
  }
  const lower = trimmed.toLowerCase()
  if (lower.startsWith("mailto:")) {
    return true
  }
  if (lower.startsWith("http://") || lower.startsWith("https://")) {
    try {
      const parsed = new URL(trimmed)
      return (
        (parsed.protocol === "http:" || parsed.protocol === "https:") &&
        parsed.hostname.length > 0
      )
    } catch {
      return false
    }
  }
  return false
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

function FileLinkChip({ label, path }: { label: string; path: string }) {
  return (
    <button
      className="inline-flex max-w-full cursor-pointer items-center gap-1 rounded-[5px] bg-subtle px-1.5 py-[0.5px] align-baseline font-mono text-[12px] text-accent-text shadow-[inset_0_0_0_0.5px_var(--border-hairline)] transition-colors hover:bg-hover"
      data-testid="md-file-link"
      onClick={(event) => {
        event.preventDefault()
        const match = /(?:#L?|:)(\d+)(?:-L?\d+|:\d+)?$/i.exec(path)
        dispatchOpenWorkspaceFile(
          match ? path.slice(0, match.index) : path,
          match ? Number(match[1]) : undefined,
        )
      }}
      title={path}
      type="button"
    >
      <span className="truncate">{label}</span>
    </button>
  )
}

function isTableStart(lines: readonly string[], idx: number): boolean {
  return (
    idx + 1 < lines.length &&
    lines[idx].includes("|") &&
    lines[idx + 1].includes("|") &&
    TABLE_SEPARATOR_RE.test(lines[idx + 1].trim())
  )
}

function splitTableRow(line: string): string[] {
  let trimmed = line.trim()
  if (trimmed.startsWith("|")) {
    trimmed = trimmed.slice(1)
  }
  if (trimmed.endsWith("|")) {
    trimmed = trimmed.slice(0, -1)
  }
  return trimmed.split("|").map((cell) => cell.trim())
}

const openingFence = /^(`{3,}|~{3,})(.*)$/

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

function CodeBlock({
  code,
  lang,
  labels,
}: {
  code: string
  lang: string
  labels?: MarkdownLabels
}) {
  const [copied, setCopied] = useState(false)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current)
      }
    }
  }, [])

  return (
    <div className="my-2 overflow-hidden rounded-[8px] bg-tray shadow-[inset_0_0_0_0.5px_var(--border-hairline)]">
      <div className="flex items-center justify-between border-b border-hairline px-3 py-1">
        <span className="font-mono text-[11px] text-ink-muted">{lang}</span>
        <button
          className="cursor-pointer rounded-[4px] px-1.5 py-0.5 text-[11px] text-ink-muted transition-colors hover:bg-hover hover:text-ink-primary"
          data-testid="code-copy-btn"
          onClick={() => {
            const write = navigator.clipboard?.writeText(code)
            if (!write) {
              return
            }
            void write
              .then(() => {
                setCopied(true)
                if (timerRef.current !== null) {
                  clearTimeout(timerRef.current)
                }
                timerRef.current = setTimeout(() => {
                  setCopied(false)
                  timerRef.current = null
                }, 1500)
              })
              .catch(() => {})
          }}
          type="button"
        >
          {copied ? (labels?.copied ?? "Copied") : (labels?.copy ?? "Copy")}
        </button>
      </div>
      <pre className="overflow-x-auto px-3 py-2.5 font-mono text-[12.5px] leading-[1.55] text-ink-primary">
        <code>{code}</code>
      </pre>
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

/**
 * Render inline prose tokens (backtick code, safe links, bold, italic,
 * `@agent` Morandi chips) as pure React nodes — zero `dangerouslySetInnerHTML`,
 * zero XSS surface.
 */
export function renderInline(
  text: string,
  agents: readonly AgentProfile[],
  keyPrefix: string,
  inBold = false,
  inItalic = false,
  options: MarkdownOptions = {},
): ReactNode[] {
  const parts = [
    imagePattern.source,
    "`[^`\\n]+`",
    "\\[[^\\]\\n]+\\]\\([^)\\s]+\\)",
  ]
  if (!inBold) {
    parts.push("\\*\\*[^*\\n]+\\*\\*")
  }
  if (!inItalic) {
    parts.push("(?<!\\*)\\*(?!\\s)[^*\\n]+(?<!\\s)\\*(?!\\*)")
  }
  parts.push("(?<![\\w@])@[\\w-]+")
  const tokenPattern = new RegExp(`(${parts.join("|")})`, "g")
  const nodes: ReactNode[] = []
  let cursor = 0
  let part = 0
  for (const match of text.matchAll(tokenPattern)) {
    const start = match.index ?? 0
    if (start > cursor) {
      nodes.push(text.slice(cursor, start))
    }
    const token = match[0]
    const key = `${keyPrefix}-${part}`
    part += 1
    if (token.startsWith("`") && token.endsWith("`") && token.length >= 2) {
      nodes.push(
        <code
          className="rounded-[4px] bg-surface px-[5px] py-[1px] font-mono text-[12.5px] shadow-[inset_0_0_0_0.5px_var(--border-hairline)]"
          key={key}
        >
          {token.slice(1, -1)}
        </code>,
      )
    } else if (token.startsWith("![")) {
      const matchImage = imagePattern.exec(token)
      const resolved =
        matchImage && resolveImageSrc(matchImage[2], options.basePath)
      if (resolved && matchImage) {
        if (resolved.localPath) options.onLocalImage?.(resolved.localPath)
        nodes.push(
          <MarkdownImage
            key={key + resolved.src}
            {...resolved}
            alt={matchImage[1]}
            onOpenImage={options.onOpenImage}
          />,
        )
      } else nodes.push(token)
    } else if (token.startsWith("[")) {
      const linkMatch = /^\[([^\]\n]+)\]\(([^)\s]+)\)$/.exec(token)
      const label = linkMatch?.[1]
      const url = linkMatch?.[2]?.trim()
      const localPath = label && url ? workspaceLink(url) : null
      if (label && localPath !== null) {
        nodes.push(<FileLinkChip key={key} label={label} path={localPath} />)
      } else if (label && url && isSafeUrl(url)) {
        nodes.push(
          <a
            className="text-accent-text underline underline-offset-2 hover:opacity-80"
            href={url}
            key={key}
            rel="noopener noreferrer"
            target="_blank"
          >
            {label}
          </a>,
        )
      } else {
        nodes.push(token)
      }
    } else if (
      !inBold &&
      token.startsWith("**") &&
      token.endsWith("**") &&
      token.length >= 4
    ) {
      nodes.push(
        <strong className="font-semibold text-ink-primary" key={key}>
          {renderInline(
            token.slice(2, -2),
            agents,
            `${key}-b`,
            true,
            inItalic,
            options,
          )}
        </strong>,
      )
    } else if (
      !inItalic &&
      token.startsWith("*") &&
      token.endsWith("*") &&
      !token.startsWith("**") &&
      token.length >= 3
    ) {
      nodes.push(
        <em className="italic" key={key}>
          {renderInline(
            token.slice(1, -1),
            agents,
            `${key}-i`,
            inBold,
            true,
            options,
          )}
        </em>,
      )
    } else if (token.startsWith("@")) {
      const name = token.slice(1)
      const matched = agents.find(
        (a) => a.name.toLowerCase() === name.toLowerCase(),
      )
      if (matched) {
        const tone = toneForAgent(matched.providerId)
        nodes.push(
          <span
            className="inline-flex items-center gap-1 rounded-[5px] py-[1px] pl-1 pr-1.5 align-[-2px] text-[12px] font-medium"
            key={key}
            style={{ background: tone.bg, color: tone.fg }}
          >
            <AgentAvatar
              avatar={matched.avatar}
              name={matched.name}
              providerId={matched.providerId}
              size="xs"
            />
            {matched.name}
          </span>,
        )
      } else {
        nodes.push(token)
      }
    } else {
      nodes.push(token)
    }
    cursor = start + token.length
  }
  if (cursor < text.length) {
    nodes.push(text.slice(cursor))
  }
  return nodes
}

function isHorizontalRule(trimmed: string): boolean {
  return /^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)
}

function leadingSpaces(line: string): number {
  const expanded = line.replace(/\t/g, "  ")
  const match = /^ */.exec(expanded)
  return match ? match[0].length : 0
}

function bulletIndentClass(spaces: number): string {
  if (spaces >= 4) {
    return "ml-8"
  }
  if (spaces >= 2) {
    return "ml-4"
  }
  return "ml-0"
}

/**
 * Strips common Markdown syntax into a concise single-line plain-text preview
 * suitable for compact cards (`line-clamp-*`).
 */
export function stripMarkdown(text: string): string {
  return text
    .replace(new RegExp(imagePattern.source, "g"), "$1")
    .replace(/```[^\n]*\n?/g, " ")
    .replace(/^\s*>\s?/gm, "")
    .replace(/^\s*(-{3,}|\*{3,}|_{3,})\s*$/gm, " ")
    .replace(/^\s*#{1,6}\s+/gm, "")
    .replace(/^\s*[-*+]\s+/gm, "")
    .replace(/^\s*\d+\.\s+/gm, "")
    .replace(/\[([^\]\n]+)\]\([^)\s]+\)/g, "$1")
    .replace(/`([^`\n]+)`/g, "$1")
    .replace(/\*\*([^*\n]+)\*\*/g, "$1")
    .replace(/(?<!\w)__([^_\n]+)__(?!\w)/g, "$1")
    .replace(/\*([^*\n]+)\*/g, "$1")
    .replace(/(?<!\w)_([^_\n]+)_(?!\w)/g, "$1")
    .replace(/\s+/g, " ")
    .trim()
}

/**
 * Lightweight safe Markdown renderer for agent replies and human bubbles:
 * fenced code blocks (with copy), GFM tables, blockquotes, horizontal rules,
 * headings, nested bullet lists, numbered lists, paragraphs, inline code,
 * safe links, nested bold/italic, and `@agent` chips.
 */
export function renderMarkdown(
  text: string,
  agents: readonly AgentProfile[],
  keyPrefix = "md",
  options: MarkdownOptions = {},
): ReactNode[] {
  const labels = options.labels ?? options
  const inline = (
    value: string,
    profiles: readonly AgentProfile[],
    key: string,
  ) => renderInline(value, profiles, key, false, false, options)
  const blocks: ReactNode[] = []
  const lines = text.split("\n")
  let i = 0
  let blockIdx = 0

  while (i < lines.length) {
    const line = lines[i]
    const trimmed = line.trim()

    // Fenced code block
    const fence = openingFence.exec(trimmed)
    if (fence) {
      const fenceChar = fence[1][0]
      const fenceLen = fence[1].length
      const lang = fence[2].trim()
      const closingFence = new RegExp(`^${fenceChar}{${fenceLen},}$`)
      const codeLines: string[] = []
      i += 1
      while (i < lines.length && !closingFence.test(lines[i].trim())) {
        codeLines.push(lines[i])
        i += 1
      }
      if (i < lines.length) {
        i += 1
      }
      const key = `${keyPrefix}-code-${blockIdx}`
      blocks.push(
        lang === "quoted_reference" ? (
          <QuotedReferenceCard key={key} lines={codeLines} />
        ) : (
          <CodeBlock
            code={codeLines.join("\n")}
            key={key}
            labels={labels}
            lang={lang}
          />
        ),
      )
      blockIdx += 1
      continue
    }

    // Blank line separator
    if (trimmed === "") {
      i += 1
      continue
    }

    // GFM table
    if (isTableStart(lines, i)) {
      const headers = splitTableRow(lines[i])
      i += 2
      const bodyRows: string[][] = []
      while (i < lines.length) {
        const rt = lines[i].trim()
        if (
          rt === "" ||
          !lines[i].includes("|") ||
          openingFence.test(rt) ||
          isHorizontalRule(rt) ||
          /^>\s?/.test(rt)
        ) {
          break
        }
        bodyRows.push(splitTableRow(lines[i]))
        i += 1
      }
      blocks.push(
        <div
          className="my-2 overflow-x-auto rounded-[8px] shadow-[inset_0_0_0_0.5px_var(--border-hairline)]"
          key={`${keyPrefix}-tbl-${blockIdx}`}
        >
          <table className="w-full border-collapse text-left text-[13px]">
            <thead className="bg-tray">
              <tr>
                {headers.map((cell, cIdx) => (
                  <th
                    className="px-3 py-1.5 font-semibold text-ink-primary"
                    key={`${keyPrefix}-th-${blockIdx}-${
                      // biome-ignore lint/suspicious/noArrayIndexKey: static parsed markdown table
                      cIdx
                    }`}
                  >
                    {inline(
                      cell,
                      agents,
                      `${keyPrefix}-thi-${blockIdx}-${cIdx}`,
                    )}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {bodyRows.map((row, rIdx) => (
                <tr
                  className="border-t border-hairline"
                  key={`${keyPrefix}-tr-${blockIdx}-${
                    // biome-ignore lint/suspicious/noArrayIndexKey: static parsed markdown table
                    rIdx
                  }`}
                >
                  {row.map((cell, cIdx) => (
                    <td
                      className="px-3 py-1.5 text-ink-secondary"
                      // biome-ignore lint/suspicious/noArrayIndexKey: static parsed markdown table
                      key={`${keyPrefix}-td-${blockIdx}-${rIdx}-${cIdx}`}
                    >
                      {inline(
                        cell,
                        agents,
                        `${keyPrefix}-tdi-${blockIdx}-${rIdx}-${cIdx}`,
                      )}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      )
      blockIdx += 1
      continue
    }

    // Blockquote
    if (/^>\s?/.test(trimmed)) {
      const quoteLines: string[] = []
      while (i < lines.length && /^>\s?/.test(lines[i].trimStart())) {
        quoteLines.push(lines[i].trimStart().replace(/^>\s?/, ""))
        i += 1
      }
      blocks.push(
        <blockquote
          className="my-1.5 border-l-2 border-border-strong pl-3 text-[13.5px] text-ink-secondary"
          key={`${keyPrefix}-bq-${blockIdx}`}
        >
          <div className="whitespace-pre-wrap">
            {inline(
              quoteLines.join("\n"),
              agents,
              `${keyPrefix}-bqi-${blockIdx}`,
            )}
          </div>
        </blockquote>,
      )
      blockIdx += 1
      continue
    }

    // Horizontal rule
    if (isHorizontalRule(trimmed)) {
      blocks.push(
        <hr
          className="my-2 border-0 border-t border-hairline"
          key={`${keyPrefix}-hr-${blockIdx}`}
        />,
      )
      blockIdx += 1
      i += 1
      continue
    }

    // Heading
    const headingMatch = /^(#{1,3})\s+(.+)$/.exec(trimmed)
    if (headingMatch) {
      const level = headingMatch[1].length
      const content = headingMatch[2]
      blocks.push(
        <div
          className={
            level === 1
              ? "mt-3 mb-1 text-[16px] font-semibold tracking-[-0.015em] text-ink-primary"
              : "mt-2.5 mb-0.5 text-[14px] font-semibold text-ink-primary"
          }
          key={`${keyPrefix}-h-${blockIdx}`}
        >
          {inline(content, agents, `${keyPrefix}-hi-${blockIdx}`)}
        </div>,
      )
      blockIdx += 1
      i += 1
      continue
    }

    // Unordered list (preserves nested bullet indentation)
    if (/^[-*]\s+/.test(trimmed)) {
      const items: Array<{ text: string; indent: number }> = []
      while (i < lines.length && /^[-*]\s+/.test(lines[i].trim())) {
        items.push({
          text: lines[i].trim().replace(/^[-*]\s+/, ""),
          indent: leadingSpaces(lines[i]),
        })
        i += 1
      }
      blocks.push(
        <ul
          className="my-1.5 list-disc space-y-1 pl-5 text-[14px] leading-[1.6]"
          key={`${keyPrefix}-ul-${blockIdx}`}
        >
          {items.map((item, idx) => (
            <li
              className={bulletIndentClass(item.indent)}
              key={`${keyPrefix}-ul-${blockIdx}-${
                // biome-ignore lint/suspicious/noArrayIndexKey: static parsed markdown list
                idx
              }`}
            >
              {inline(item.text, agents, `${keyPrefix}-uli-${blockIdx}-${idx}`)}
            </li>
          ))}
        </ul>,
      )
      blockIdx += 1
      continue
    }

    // Ordered list
    if (/^\d+\.\s+/.test(trimmed)) {
      const firstNumber = Number.parseInt(trimmed, 10)
      const indent = leadingSpaces(line)
      const items: Array<{ text: string; nested: string[] }> = []
      while (
        i < lines.length &&
        leadingSpaces(lines[i]) === indent &&
        /^\d+\.\s+/.test(lines[i].trim())
      ) {
        const text = lines[i++].trim().replace(/^\d+\.\s+/, "")
        const nested: string[] = []
        while (
          i < lines.length &&
          leadingSpaces(lines[i]) > indent &&
          /^(?:[-*]|\d+\.)\s+/.test(lines[i].trim())
        ) {
          nested.push(lines[i++])
        }
        items.push({ text, nested })
      }
      blocks.push(
        <ol
          start={firstNumber > 1 ? firstNumber : undefined}
          className="my-1.5 list-decimal space-y-1 pl-5 text-[14px] leading-[1.6]"
          key={`${keyPrefix}-ol-${blockIdx}`}
        >
          {items.map((item, idx) => (
            <li
              key={`${keyPrefix}-ol-${blockIdx}-${
                // biome-ignore lint/suspicious/noArrayIndexKey: static parsed markdown list
                idx
              }`}
            >
              {inline(item.text, agents, `${keyPrefix}-oli-${blockIdx}-${idx}`)}
              {item.nested.length > 0 &&
                renderMarkdown(
                  item.nested
                    .map((line) =>
                      line
                        .replace(/\t/g, "  ")
                        .slice(leadingSpaces(item.nested[0])),
                    )
                    .join("\n"),
                  agents,
                  `${keyPrefix}-nested-${blockIdx}-${idx}`,
                  options,
                )}
            </li>
          ))}
        </ol>,
      )
      blockIdx += 1
      continue
    }

    // Paragraph (consecutive non-special lines)
    const paraLines: string[] = []
    while (i < lines.length) {
      const cur = lines[i]
      const ct = cur.trim()
      if (
        ct === "" ||
        openingFence.test(ct) ||
        isTableStart(lines, i) ||
        /^>\s?/.test(ct) ||
        isHorizontalRule(ct) ||
        /^#{1,3}\s+/.test(ct) ||
        /^[-*]\s+/.test(ct) ||
        /^\d+\.\s+/.test(ct)
      ) {
        break
      }
      paraLines.push(cur)
      i += 1
    }
    blocks.push(
      <div
        className="whitespace-pre-wrap break-words text-[14px] leading-[1.62]"
        key={`${keyPrefix}-p-${blockIdx}`}
      >
        {inline(paraLines.join("\n"), agents, `${keyPrefix}-pi-${blockIdx}`)}
      </div>,
    )
    blockIdx += 1
  }

  return blocks
}
