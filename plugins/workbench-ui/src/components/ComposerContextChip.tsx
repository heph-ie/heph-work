import type { ComposerContextInput } from "@heph/plugin-sdk/client"
import { FileText, MousePointerClick, X } from "lucide-react"
import { useId, useState } from "react"
import { useApp } from "../app-context.js"
import { useImagePreview } from "./ComposerImageThumbnails.js"

export function ComposerContextChip({
  context: { title, subtitle, text, note, kind },
  image,
  disabled,
  onRemove,
}: {
  context: ComposerContextInput
  image?: File
  disabled: boolean
  onRemove: () => void
}) {
  const { t } = useApp()
  const preview = useImagePreview(image)
  const Icon = kind === "element" ? MousePointerClick : FileText
  const id = useId()
  const [hover, setHover] = useState(false)
  const [focus, setFocus] = useState(false)
  const open = hover || focus
  return (
    <fieldset
      className="relative inline-flex max-w-full items-center gap-1.5 rounded-[8px] bg-subtle py-1 pl-1.5 pr-1 text-[12px] shadow-[inset_0_0_0_0.5px_var(--border-hairline)]"
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
    >
      <button
        type="button"
        className="inline-flex min-w-0 cursor-pointer items-center gap-1.5"
        aria-label={t.previewContext(title)}
        aria-describedby={open ? id : undefined}
        onFocus={() => setFocus(true)}
        onBlur={() => setFocus(false)}
        onClick={(event) => event.currentTarget.focus()}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            setHover(false)
            setFocus(false)
          }
        }}
      >
        {preview ? (
          <img
            src={preview}
            alt={image?.name ?? ""}
            className="size-5 shrink-0 rounded-[4px] border border-hairline object-cover"
          />
        ) : (
          <Icon size={13} className="shrink-0 text-ink-secondary" />
        )}
        <span className="max-w-[160px] truncate font-medium text-ink-primary">
          {title}
        </span>
        {subtitle && (
          <span className="max-w-[140px] truncate font-mono text-[11px] text-ink-muted">
            {subtitle}
          </span>
        )}
      </button>
      <button
        type="button"
        disabled={disabled}
        aria-label={t.removeContext(title)}
        onClick={onRemove}
        className="shrink-0 cursor-pointer rounded p-1 text-ink-muted hover:bg-surface hover:text-ink-primary"
      >
        <X size={12} />
      </button>
      {open && (
        <span className="absolute bottom-full left-0 z-30 w-[280px] pb-1.5">
          <span
            id={id}
            role="tooltip"
            className="block overflow-hidden rounded-[10px] border border-hairline bg-surface shadow-sheet"
          >
            {preview && (
              <img
                src={preview}
                alt={image?.name ?? ""}
                className="max-h-[150px] w-full border-b border-hairline bg-subtle object-contain"
              />
            )}
            <span className="block p-3">
              {note && (
                <span className="mb-2 block max-h-[120px] overflow-auto whitespace-pre-wrap break-words font-sans text-[12.5px] text-ink-primary">
                  {note}
                </span>
              )}
              <span className="block truncate font-mono text-[11px] text-ink-secondary">
                {title}
              </span>
              {subtitle && (
                <span className="block truncate font-mono text-[11px] text-ink-muted">
                  {subtitle}
                </span>
              )}
              <span className="mt-2 block max-h-[120px] overflow-auto whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed text-ink-secondary">
                {text}
              </span>
            </span>
          </span>
        </span>
      )}
    </fieldset>
  )
}
