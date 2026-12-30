import type { HephClientContext } from "@heph/plugin-sdk/client"
import {
  hasControlChar,
  isSafeMarkdownUrl,
  renderMarkdown as render,
} from "@heph/ui"
import { useState } from "react"

interface MarkdownOptions {
  ctx: HephClientContext
  workspaceId: string
  threadId?: string
  path: string
  locale: "en" | "zh-CN"
}

function localPath(url: string, base: string) {
  if (/^(?:[a-z][\w+.-]*:|[/#?])/i.test(url) || hasControlChar(url)) return null
  const parts = base.split("/").slice(0, -1)
  try {
    for (const segment of decodeURIComponent(url).split("/")) {
      if (segment === "..") {
        if (!parts.length) return null
        parts.pop()
      } else if (segment && segment !== ".") parts.push(segment)
    }
  } catch {
    return null
  }
  return parts.join("/")
}

function MarkdownImage({
  url,
  alt,
  options,
}: {
  url: string
  alt: string
  options: MarkdownOptions
}) {
  const [failed, setFailed] = useState(false)
  const { ctx, workspaceId, threadId } = options
  const path = localPath(url.split(/[?#]/)[0], options.path)
  const src =
    path && /\.(png|jpe?g|webp|gif|avif)$/i.test(path)
      ? ctx.resourceUrl(
          `/api/workspace-file?${new URLSearchParams({ workspaceId, ...(threadId ? { threadId } : {}), path })}`,
        )
      : /^https?:\/\//i.test(url) && isSafeMarkdownUrl(url)
        ? url
        : null
  if (!src || failed) return alt || url
  return (
    <figure className="my-2 inline-block max-w-full">
      <img
        src={src}
        alt={alt}
        loading="lazy"
        onError={() => setFailed(true)}
        className="block max-h-[420px] max-w-full rounded-[10px] border border-hairline bg-tray object-contain"
      />
      {alt && (
        <span className="block truncate px-3 py-1 text-xs text-ink-muted">
          {alt}
        </span>
      )}
    </figure>
  )
}

export function renderMarkdown(
  text: string,
  options: MarkdownOptions,
  keyPrefix = "md",
) {
  return render(
    text,
    {
      labels:
        options.locale === "zh-CN"
          ? { copy: "复制", copied: "已复制" }
          : undefined,
      resolveFile: (url) => localPath(url, options.path),
      onOpenFile: (path, line) =>
        options.ctx.inspector.openResource(`heph://file/${path}`, {
          path,
          line,
        }),
      renderImage: (url, alt, key) => (
        <MarkdownImage key={key} url={url} alt={alt} options={options} />
      ),
    },
    keyPrefix,
  )
}
