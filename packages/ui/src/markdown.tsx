import { type ReactNode, useEffect, useRef, useState } from "react"

export interface MarkdownLabels {
  copy?: string
  copied?: string
}

export interface MarkdownRendererOptions {
  labels?: MarkdownLabels
  resolveFile: (url: string) => string | null
  onOpenFile: (path: string, line?: number) => void
  renderImage: (url: string, alt: string, key: string) => ReactNode
  leadingToken?: { text: string; node: ReactNode }
  mentionTokens?: readonly string[]
  renderMention?: (name: string, key: string) => ReactNode
  renderQuote?: (lines: string[], key: string) => ReactNode
}

const imagePattern = /!\[([^\]\n]*)\]\(([^)\n]+)\)/

const TABLE_SEPARATOR_RE = /^\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?$/

export function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) {
      return true
    }
  }
  return false
}

export function isSafeMarkdownUrl(url: string): boolean {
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

export function MarkdownFileLink({
  label,
  path,
  onOpenFile,
}: {
  label: string
  path: string
  onOpenFile: MarkdownRendererOptions["onOpenFile"]
}) {
  return (
    <button
      className="inline-flex max-w-full cursor-pointer items-center gap-1 rounded-[5px] bg-subtle px-1.5 py-[0.5px] align-baseline font-mono text-[12px] text-accent-text shadow-[inset_0_0_0_0.5px_var(--border-hairline)] transition-colors hover:bg-hover"
      data-testid="md-file-link"
      onClick={(event) => {
        event.preventDefault()
        const match = /(?:#L?|:)(\d+)(?:-L?\d+|:\d+)?$/i.exec(path)
        const file = match ? path.slice(0, match.index) : path
        onOpenFile(file, match ? Number(match[1]) : undefined)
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
  const revision = useRef(0)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    return () => {
      revision.current++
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
            const request = ++revision.current
            const write = navigator.clipboard?.writeText(code)
            if (!write) {
              return
            }
            void write
              .then(() => {
                if (request !== revision.current) return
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

function mentionPattern(tokens: readonly string[] = []): string {
  const labels = [...new Set(tokens)]
    .filter((label) => label && !hasControlChar(label))
    .sort((a, b) => b.length - a.length)
    .map((label) => label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
  labels.push("[\\w-]+")
  return `(?<![\\w@])@(?:${labels.join("|")})(?![\\w-])`
}

function renderInline(
  text: string,
  options: MarkdownRendererOptions,
  keyPrefix: string,
  mentions: string | undefined,
  inBold = false,
  inItalic = false,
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
  if (mentions && text.includes("@")) parts.push(mentions)
  const tokenPattern = new RegExp(parts.join("|"), "gi")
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
      if (matchImage) {
        const url = matchImage[2]
          .trim()
          .replace(/\s+"[^"]*"$/, "")
          .replace(/^<(.+)>$/, "$1")
        nodes.push(options.renderImage(url, matchImage[1], key + url) ?? token)
      } else nodes.push(token)
    } else if (token.startsWith("[")) {
      const linkMatch = /^\[([^\]\n]+)\]\(([^)\s]+)\)$/.exec(token)
      const label = linkMatch?.[1]
      const url = linkMatch?.[2]?.trim()
      const local = label && url ? options.resolveFile(url) : null
      if (label && local) {
        nodes.push(
          <MarkdownFileLink
            key={key}
            label={label}
            path={local}
            onOpenFile={options.onOpenFile}
          />,
        )
      } else if (label && url && isSafeMarkdownUrl(url)) {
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
            options,
            `${key}-b`,
            mentions,
            true,
            inItalic,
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
            options,
            `${key}-i`,
            mentions,
            inBold,
            true,
          )}
        </em>,
      )
    } else if (token.startsWith("@") && options.renderMention) {
      nodes.push(options.renderMention(token.slice(1), key) ?? token)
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

const openingFence = /^(`{3,}|~{3,})(.*)$/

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

export function renderMarkdown(
  text: string,
  options: MarkdownRendererOptions,
  keyPrefix = "md",
): ReactNode[] {
  const { labels } = options
  const mentions =
    options.renderMention && text.includes("@")
      ? mentionPattern(options.mentionTokens)
      : undefined
  const inline = (value: string, key: string) =>
    renderInline(value, options, key, mentions)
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
        lang === "quoted_reference" && options.renderQuote ? (
          options.renderQuote(codeLines, key)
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
                    {inline(cell, `${keyPrefix}-thi-${blockIdx}-${cIdx}`)}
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
            {inline(quoteLines.join("\n"), `${keyPrefix}-bqi-${blockIdx}`)}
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
          {inline(content, `${keyPrefix}-hi-${blockIdx}`)}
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
              {inline(item.text, `${keyPrefix}-uli-${blockIdx}-${idx}`)}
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
              {inline(item.text, `${keyPrefix}-oli-${blockIdx}-${idx}`)}
              {item.nested.length > 0 &&
                renderMarkdown(
                  item.nested
                    .map((line) =>
                      line
                        .replace(/\t/g, "  ")
                        .slice(leadingSpaces(item.nested[0])),
                    )
                    .join("\n"),
                  options,
                  `${keyPrefix}-nested-${blockIdx}-${idx}`,
                )}
            </li>
          ))}
        </ol>,
      )
      blockIdx += 1
      continue
    }

    // Paragraph (consecutive non-special lines)
    const token =
      i === 0 &&
      options.leadingToken &&
      text.startsWith(options.leadingToken.text)
        ? options.leadingToken
        : undefined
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
        {token?.node}
        {inline(
          paraLines.join("\n").slice(token?.text.length ?? 0),
          `${keyPrefix}-pi-${blockIdx}`,
        )}
      </div>,
    )
    blockIdx += 1
  }

  return blocks
}
