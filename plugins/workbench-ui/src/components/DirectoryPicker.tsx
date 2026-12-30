import { formatErrorMessage, useAsyncResource } from "@heph/ui"
import { ArrowUp, Folder, FolderOpen } from "lucide-react"
import { useEffect, useState } from "react"
import { useApp, useEndpointGeneration } from "../app-context.js"
import { isImeCompositionKey } from "../lib/ime.js"
import { Button } from "../primitives/Button.js"

interface DirectoryEntry {
  name: string
  path: string
  isGit: boolean
}

interface DirectoryListResult {
  currentPath: string
  parentPath: string | null
  exists: boolean
  dirs: DirectoryEntry[]
}

export interface DirectoryPickerProps {
  value: string
  onChange: (next: string) => void
  onSuggestName?: (folderName: string) => void
  disabled?: boolean
  placeholder?: string
  inputTestId: string
  inputClassName?: string
  onEnter?: () => void
}

const DEFAULT_INPUT_CLASS =
  "h-8 min-w-0 flex-1 rounded-[var(--r-sm)] bg-canvas px-2.5 font-mono text-[12px] text-ink-primary outline-none shadow-hairline disabled:opacity-60"

/**
 * Path input paired with an inline daemon-backed directory browser
 * (`fs.listDirs`). Supports 1-click folder selection + drill-down, Git
 * repo badges, stale-request protection, and CJK IME Enter guarding.
 */
export function DirectoryPicker({
  value,
  onChange,
  onSuggestName,
  disabled = false,
  placeholder,
  inputTestId,
  inputClassName = DEFAULT_INPUT_CLASS,
  onEnter,
}: DirectoryPickerProps) {
  const { client, t } = useApp()
  const [open, setOpen] = useState(false)
  const [browsePath, setBrowsePath] = useState("")
  const generation = useEndpointGeneration()
  const resource = useAsyncResource(
    () =>
      client.call<DirectoryListResult>("fs.listDirs", {
        path: browsePath || undefined,
      }),
    {
      key: JSON.stringify([generation, browsePath]),
      enabled: open && !disabled,
    },
  )
  const listing = resource.data
  const loading =
    resource.status === "loading" || resource.status === "refreshing"
  const error =
    resource.status === "failed"
      ? formatErrorMessage(resource.error) || t.requestFailed
      : null

  useEffect(() => {
    if (disabled) setOpen(false)
  }, [disabled])

  function toggleBrowse() {
    if (disabled) return
    if (!open) setBrowsePath(value.trim())
    setOpen(!open)
  }

  function handleSelectDir(dir: DirectoryEntry) {
    onChange(dir.path)
    onSuggestName?.(dir.name)
    setBrowsePath(dir.path)
  }

  return (
    <div className="mt-1 flex flex-col gap-1.5">
      <div className="flex items-center gap-1.5">
        <input
          className={inputClassName}
          data-testid={inputTestId}
          disabled={disabled}
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={(event) => {
            if (isImeCompositionKey(event)) {
              if (event.key === "Enter") {
                event.preventDefault()
              }
              return
            }
            if (event.key === "Enter" && onEnter) {
              event.preventDefault()
              onEnter()
            }
          }}
          placeholder={placeholder}
          value={value}
        />
        <Button
          aria-expanded={open}
          aria-label={t.browse}
          title={t.browse}
          data-testid="dir-picker-browse"
          disabled={disabled}
          onClick={toggleBrowse}
          size="icon-sm"
          variant="secondary"
        >
          <FolderOpen size={14} />
        </Button>
      </div>

      {open ? (
        <div
          className="overflow-hidden rounded-[var(--r-sm)] bg-canvas shadow-hairline"
          data-testid="dir-picker-panel"
        >
          <div className="flex items-center justify-between gap-2 border-b border-hairline bg-tray px-2.5 py-1.5">
            {(listing?.currentPath ?? browsePath) !== value.trim() ? (
              <span
                className="min-w-0 flex-1 truncate font-mono text-[11px] text-ink-secondary"
                title={listing?.currentPath ?? browsePath}
              >
                {listing?.currentPath || browsePath || "…"}
              </span>
            ) : (
              <div className="flex-1" />
            )}
            {listing && listing.parentPath !== null ? (
              <Button
                aria-label={t.upFolder}
                data-testid="dir-picker-up"
                disabled={loading}
                onClick={() => {
                  if (listing.parentPath !== null) {
                    setBrowsePath(listing.parentPath)
                  }
                }}
                size="icon-sm"
                title={t.upFolder}
                variant="ghost"
              >
                <ArrowUp size={14} />
              </Button>
            ) : null}
          </div>

          <div className="max-h-[180px] overflow-y-auto p-1">
            {error ? (
              <div className="flex items-center justify-between gap-2 px-2 py-2 text-[11.5px] text-status-fail-fg">
                <span className="min-w-0 break-words">{error}</span>
                <Button
                  className="shrink-0"
                  data-testid="dir-picker-retry"
                  disabled={loading}
                  onClick={() => {
                    void resource.refresh()
                  }}
                  size="sm"
                  variant="ghost"
                >
                  {t.retry}
                </Button>
              </div>
            ) : loading && !listing ? (
              <div className="px-2 py-2 text-[11.5px] text-ink-muted">
                {t.loading}
              </div>
            ) : listing && listing.dirs.length === 0 ? (
              <div className="px-2 py-2 text-[11.5px] text-ink-muted">
                {t.noSubdirs}
              </div>
            ) : (
              listing?.dirs.map((dir) => (
                <button
                  className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-[5px] px-2 py-1 text-left text-[12px] text-ink-primary transition-colors hover:bg-hover"
                  data-testid={`dir-entry-${dir.name}`}
                  disabled={loading}
                  key={dir.path}
                  onClick={() => handleSelectDir(dir)}
                  type="button"
                >
                  <span className="flex min-w-0 items-center gap-1.5">
                    <Folder
                      aria-hidden
                      className="shrink-0 text-ink-muted"
                      size={13}
                      strokeWidth={1.75}
                    />
                    <span className="truncate font-mono">{dir.name}</span>
                  </span>
                  {dir.isGit ? (
                    <span className="shrink-0 rounded-[4px] bg-accent-soft px-1.5 py-[1px] text-[10px] font-medium text-accent-text">
                      {t.gitRepo}
                    </span>
                  ) : null}
                </button>
              ))
            )}
          </div>
        </div>
      ) : null}
    </div>
  )
}
