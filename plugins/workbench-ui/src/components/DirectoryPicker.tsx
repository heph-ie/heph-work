import { useEffect, useRef, useState } from "react"
import { useApp } from "../app-context.js"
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
  const [listing, setListing] = useState<DirectoryListResult | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const reqIdRef = useRef(0)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      reqIdRef.current += 1
    }
  }, [])

  useEffect(() => {
    if (disabled && open) {
      setOpen(false)
      reqIdRef.current += 1
      setLoading(false)
    }
  }, [disabled, open])

  async function loadDir(targetPath: string) {
    const reqId = reqIdRef.current + 1
    reqIdRef.current = reqId
    setBrowsePath(targetPath)
    setLoading(true)
    setError(null)
    try {
      const result = await client.call<DirectoryListResult>("fs.listDirs", {
        path: targetPath || undefined,
      })
      if (!mountedRef.current || reqIdRef.current !== reqId) {
        return
      }
      setListing(result)
      setBrowsePath(result.currentPath)
    } catch (cause) {
      if (!mountedRef.current || reqIdRef.current !== reqId) {
        return
      }
      setError(cause instanceof Error ? cause.message : t.requestFailed)
    } finally {
      if (mountedRef.current && reqIdRef.current === reqId) {
        setLoading(false)
      }
    }
  }

  function toggleBrowse() {
    if (disabled) {
      return
    }
    if (open) {
      reqIdRef.current += 1
      setOpen(false)
      setLoading(false)
      return
    }
    setOpen(true)
    void loadDir(value.trim())
  }

  function handleSelectDir(dir: DirectoryEntry) {
    onChange(dir.path)
    onSuggestName?.(dir.name)
    void loadDir(dir.path)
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
          data-testid="dir-picker-browse"
          disabled={disabled}
          onClick={toggleBrowse}
          size="sm"
          variant="secondary"
        >
          {t.browse}
        </Button>
      </div>

      {open ? (
        <div
          className="overflow-hidden rounded-[var(--r-sm)] bg-canvas shadow-hairline"
          data-testid="dir-picker-panel"
        >
          <div className="flex items-center justify-between gap-2 border-b border-hairline bg-tray px-2.5 py-1.5">
            <span
              className="min-w-0 flex-1 truncate font-mono text-[11px] text-ink-secondary"
              title={listing?.currentPath ?? browsePath}
            >
              {listing?.currentPath || browsePath || "…"}
            </span>
            {listing && listing.parentPath !== null ? (
              <Button
                aria-label={t.upFolder}
                data-testid="dir-picker-up"
                disabled={loading}
                onClick={() => {
                  if (listing.parentPath !== null) {
                    void loadDir(listing.parentPath)
                  }
                }}
                size="sm"
                title={t.upFolder}
                variant="ghost"
              >
                ↑ {t.upFolder}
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
                    void loadDir(browsePath)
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
                    <svg
                      aria-hidden
                      className="shrink-0 text-ink-muted"
                      fill="none"
                      height="13"
                      stroke="currentColor"
                      strokeWidth="1.4"
                      viewBox="0 0 16 16"
                      width="13"
                    >
                      <path d="M2 4.5a1.5 1.5 0 0 1 1.5-1.5h3l1.3 1.5H12.5A1.5 1.5 0 0 1 14 6v5.5a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 11.5v-7Z" />
                    </svg>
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
