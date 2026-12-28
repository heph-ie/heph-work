import { Check, ChevronUp, Search, SlidersHorizontal } from "lucide-react"
import { useEffect, useId, useRef, useState } from "react"
import { useApp } from "../app-context.js"
import { isImeCompositionKey } from "../lib/ime.js"
import type { AccessLevel } from "../lib/permissions.js"
import { AgentIcon } from "../primitives/AgentIcon.js"
import type { SelectOption } from "../primitives/Select.js"
import { EffortGlyph, resolveEffortGlyph } from "./EffortGlyph.js"

export interface PickerSelection<T extends string = string> {
  currentValue: T
  options: readonly SelectOption<T>[]
}

export type AccessSelection = PickerSelection<AccessLevel> & {
  disabled: boolean
}

interface Props {
  providerId?: string
  compact?: boolean
  accessSelect?: AccessSelection | null
  onAccessChange?: (value: AccessLevel) => void
  modelSelect: PickerSelection | null
  thoughtLevelSelect: (PickerSelection & { label: string }) | null
  modeSelect: PickerSelection | null
  readonlyMode: boolean
  onModelChange: (value: string) => void
  onThoughtLevelChange: (value: string) => void
  onModeChange: (value: string) => void
}

function selectedOption<T extends string>(
  selection: PickerSelection<T> | null | undefined,
) {
  return selection?.options.find(
    (option) => option.value === selection.currentValue,
  )
}

function selectedLabel(selection: PickerSelection | null | undefined) {
  return selectedOption(selection)?.label
}

/**
 * T3Code-style horizontal icon radio bar for permissions with live hover/focus
 * label + 2-line description preview (zero layout shift).
 */
export function ComposerPermissionsSection({
  accessSelect,
  onAccessChange,
  onPicked,
}: {
  accessSelect: AccessSelection
  onAccessChange?: (value: AccessLevel) => void
  onPicked?: () => void
}) {
  const { t } = useApp()
  const [preview, setPreview] = useState<AccessLevel | null>(null)
  const descId = useId()
  const shownValue = preview ?? accessSelect.currentValue
  const shown =
    accessSelect.options.find((opt) => opt.value === shownValue) ??
    accessSelect.options[0]

  return (
    <div className="grid w-72 gap-2 p-2.5" data-composer-permissions="true">
      <div className="text-[11.5px] font-medium text-ink-secondary">
        {t.accessLevel}
      </div>
      <fieldset
        aria-label={t.accessLevel}
        className="flex rounded-[8px] bg-subtle p-0.5"
      >
        {accessSelect.options.map((option) => {
          const active = option.value === accessSelect.currentValue
          return (
            <button
              aria-describedby={`${descId}-${option.value}`}
              aria-label={option.label}
              aria-pressed={active}
              className={`flex h-7 flex-1 cursor-pointer items-center justify-center rounded-[6px] transition-colors disabled:cursor-not-allowed disabled:opacity-45 motion-reduce:transition-none ${
                active
                  ? "bg-surface text-ink-primary shadow-pill"
                  : "text-ink-muted hover:bg-hover hover:text-ink-primary"
              }`}
              data-testid={`composer-access-option-${option.value}`}
              disabled={accessSelect.disabled}
              key={option.value}
              onBlur={() => setPreview(null)}
              onClick={() => {
                if (option.value !== accessSelect.currentValue) {
                  onAccessChange?.(option.value)
                }
                onPicked?.()
              }}
              onFocus={() => setPreview(option.value)}
              onKeyDown={(event) => {
                if (isImeCompositionKey(event)) return
                if (event.key !== "ArrowLeft" && event.key !== "ArrowRight")
                  return
                const group = event.currentTarget.parentElement
                if (!group) return
                const buttons = Array.from(
                  group.querySelectorAll<HTMLButtonElement>("button:enabled"),
                )
                const index = buttons.indexOf(event.currentTarget)
                if (index < 0) return
                const delta = event.key === "ArrowRight" ? 1 : -1
                const next =
                  buttons[(index + delta + buttons.length) % buttons.length]
                if (!next) return
                event.preventDefault()
                event.stopPropagation()
                next.focus()
              }}
              onPointerEnter={() => setPreview(option.value)}
              onPointerLeave={() => setPreview(null)}
              title={option.label}
              type="button"
            >
              {option.icon ?? (
                <span className="truncate px-1 text-[11px]">
                  {option.label}
                </span>
              )}
            </button>
          )
        })}
      </fieldset>
      {accessSelect.options.map((option) => (
        <span
          className="sr-only"
          id={`${descId}-${option.value}`}
          key={option.value}
        >
          {option.description ?? option.label}
        </span>
      ))}
      {shown ? (
        <div
          aria-hidden="true"
          className="grid gap-0.5"
          data-testid="composer-permissions-preview"
        >
          <span
            className={`text-[13px] font-medium ${
              shown.value === accessSelect.currentValue
                ? "text-ink-primary"
                : "text-ink-secondary"
            }`}
          >
            {shown.label}
          </span>
          <span className="min-h-8 text-[11.5px] leading-4 text-ink-muted">
            {shown.description ?? ""}
          </span>
        </div>
      ) : null}
    </div>
  )
}

/**
 * T3Code-style non-default permissions chip shown beside the model trigger
 * whenever the thread's permission level differs from the default.
 */
export function ComposerPermissionsChip({
  accessSelect,
  compact = false,
  strip = false,
  onAccessChange,
}: {
  accessSelect: AccessSelection
  compact?: boolean
  strip?: boolean
  onAccessChange?: (value: AccessLevel) => void
}) {
  const { t } = useApp()
  const [open, setOpen] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLDialogElement>(null)
  const current = selectedOption(accessSelect)

  useEffect(() => {
    if (!open) return
    const dialog = panel.current
    const initial =
      dialog?.querySelector<HTMLButtonElement>(
        'button[aria-pressed="true"]:enabled',
      ) ?? dialog?.querySelector<HTMLButtonElement>("button:enabled")
    initial?.focus()
    function dismiss(event: Event) {
      if (event.target instanceof Node && !root.current?.contains(event.target))
        setOpen(false)
    }
    document.addEventListener("click", dismiss, true)
    document.addEventListener("focusin", dismiss)
    return () => {
      document.removeEventListener("click", dismiss, true)
      document.removeEventListener("focusin", dismiss)
    }
  }, [open])

  if (!current) return null
  const tooltip = current.description
    ? `${t.accessLevel}: ${current.label} · ${current.description}`
    : `${t.accessLevel}: ${current.label}`

  return (
    <div className={`relative shrink-0 ${strip ? "ml-auto" : ""}`} ref={root}>
      <button
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={`${t.accessLevel}: ${current.label}`}
        className={`inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-[8px] px-2 font-medium ${strip ? "text-[12px] text-ink-secondary" : "text-[12.5px] text-ink-primary/80"} transition-colors hover:bg-hover hover:text-ink-primary motion-reduce:transition-none ${open ? "bg-hover text-ink-primary" : ""}`}
        data-access-value={accessSelect.currentValue}
        data-testid="composer-permissions-chip"
        disabled={accessSelect.disabled}
        onClick={() => setOpen((prev) => !prev)}
        ref={trigger}
        title={tooltip}
        type="button"
      >
        {current.icon}
        <span className={compact ? "sr-only" : "truncate"}>
          {current.label}
        </span>
      </button>
      {open ? (
        <dialog
          aria-label={t.accessLevel}
          className="absolute inset-auto right-0 bottom-full z-50 m-0 mb-2 rounded-[12px] border border-hairline bg-surface p-0 text-ink-primary shadow-popover"
          onKeyDown={(event) => {
            if (isImeCompositionKey(event)) return
            if (event.key === "Escape") {
              event.preventDefault()
              event.stopPropagation()
              setOpen(false)
              trigger.current?.focus()
            }
          }}
          open
          ref={panel}
        >
          <ComposerPermissionsSection
            accessSelect={accessSelect}
            onAccessChange={onAccessChange}
            onPicked={() => {
              setOpen(false)
              trigger.current?.focus()
            }}
          />
        </dialog>
      ) : null}
    </div>
  )
}

export function ComposerOptionsPopover({
  providerId,
  compact = false,
  accessSelect,
  onAccessChange,
  modelSelect,
  thoughtLevelSelect,
  modeSelect,
  readonlyMode,
  onModelChange,
  onThoughtLevelChange,
  onModeChange,
}: Props) {
  const { t } = useApp()
  const [open, setOpen] = useState(false)
  const [permissionsOpen, setPermissionsOpen] = useState(false)
  const [query, setQuery] = useState("")
  const root = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLDialogElement>(null)
  const modelsCol = useRef<HTMLDivElement>(null)
  const effortCol = useRef<HTMLDivElement>(null)
  const permRoot = useRef<HTMLDivElement>(null)
  const permTrigger = useRef<HTMLButtonElement>(null)
  const permPanel = useRef<HTMLDivElement>(null)

  const hasModels = Boolean(modelSelect?.options.length)
  const hasEffort = Boolean(thoughtLevelSelect?.options.length)
  const hasMode = Boolean(modeSelect?.options.length)
  const hasAccess = Boolean(accessSelect?.options.length)
  const docked = hasModels
  const permissionsOnly = !hasModels && !hasEffort && !hasMode && hasAccess

  const modelLabel = selectedLabel(modelSelect)
  const effortLabel = selectedLabel(thoughtLevelSelect)
  const modeLabel = selectedLabel(modeSelect)
  const accessOpt = selectedOption(accessSelect)
  const primaryLabel = modelLabel || modeLabel || t.composerOptionsEmpty
  const effortGlyph = thoughtLevelSelect
    ? resolveEffortGlyph(
        thoughtLevelSelect.options,
        thoughtLevelSelect.currentValue,
      )
    : null

  const tooltipSummary = [
    primaryLabel,
    effortLabel,
    modeSelect && modeSelect.currentValue !== "default" && modelLabel
      ? modeLabel
      : null,
    accessOpt?.label,
  ]
    .filter(Boolean)
    .join(" · ")

  useEffect(() => {
    if (!open) {
      setPermissionsOpen(false)
      setQuery("")
      return
    }
    const dialog = panel.current
    const initial =
      dialog?.querySelector<HTMLButtonElement>(
        'button[aria-pressed="true"]:enabled',
      ) ?? dialog?.querySelector<HTMLButtonElement>("button:enabled")
    if (initial) initial.focus()
    else dialog?.focus()
    function dismiss(event: Event) {
      if (event.target instanceof Node && !root.current?.contains(event.target))
        setOpen(false)
    }
    document.addEventListener("click", dismiss, true)
    document.addEventListener("focusin", dismiss)
    return () => {
      document.removeEventListener("click", dismiss, true)
      document.removeEventListener("focusin", dismiss)
    }
  }, [open])

  useEffect(() => {
    if (!permissionsOpen) return
    const initial =
      permPanel.current?.querySelector<HTMLButtonElement>(
        'button[aria-pressed="true"]:enabled',
      ) ?? permPanel.current?.querySelector<HTMLButtonElement>("button:enabled")
    initial?.focus()
    function dismissPerm(event: Event) {
      if (
        event.target instanceof Node &&
        !permRoot.current?.contains(event.target)
      ) {
        setPermissionsOpen(false)
      }
    }
    document.addEventListener("click", dismissPerm, true)
    return () => document.removeEventListener("click", dismissPerm, true)
  }, [permissionsOpen])

  const filteredModels =
    modelSelect?.options.filter((opt) => {
      const q = query.trim().toLowerCase()
      if (!q) return true
      return (
        opt.label.toLowerCase().includes(q) ||
        opt.value.toLowerCase().includes(q)
      )
    }) ?? []

  function focusEffortColumn() {
    const col = effortCol.current
    if (!col) return
    const target =
      col.querySelector<HTMLButtonElement>(
        'button[aria-pressed="true"]:enabled',
      ) ?? col.querySelector<HTMLButtonElement>("button:enabled")
    target?.focus()
  }

  function handleArrowNav(
    event: React.KeyboardEvent<HTMLElement>,
    container: HTMLElement | null,
  ) {
    if (isImeCompositionKey(event)) return
    if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return
    if (!(event.target instanceof HTMLButtonElement)) return
    const buttons = Array.from(
      (container ?? event.currentTarget).querySelectorAll<HTMLButtonElement>(
        "button:enabled",
      ),
    )
    const index = buttons.indexOf(event.target)
    if (index < 0) return
    const delta = event.key === "ArrowUp" ? -1 : 1
    event.preventDefault()
    event.stopPropagation()
    buttons[(index + delta + buttons.length) % buttons.length]?.focus()
  }

  const rightColumnBody = (
    <>
      {hasEffort && thoughtLevelSelect ? (
        <fieldset className="min-w-0">
          <legend className="px-2 pt-1.5 pb-1 text-[11.5px] font-medium text-ink-secondary">
            {thoughtLevelSelect.label}
          </legend>
          <div className="flex flex-col gap-0.5">
            {thoughtLevelSelect.options.map((option) => {
              const active = option.value === thoughtLevelSelect.currentValue
              return (
                <button
                  aria-pressed={active}
                  className={`flex h-8 w-full cursor-pointer items-center justify-between gap-2 rounded-[6px] px-2 text-left text-[12.5px] transition-colors enabled:hover:bg-hover motion-reduce:transition-none ${
                    active
                      ? "bg-active font-medium text-ink-primary"
                      : "text-ink-primary/85 hover:text-ink-primary"
                  }`}
                  data-testid={`composer-thought-option-${option.value}`}
                  key={option.value}
                  onClick={() => onThoughtLevelChange(option.value)}
                  type="button"
                >
                  <span className="truncate">{option.label}</span>
                  {active ? (
                    <Check aria-hidden className="shrink-0" size={14} />
                  ) : null}
                </button>
              )
            })}
          </div>
        </fieldset>
      ) : null}

      {hasMode && modeSelect ? (
        <fieldset className="min-w-0">
          <legend className="px-2 pt-2 pb-1 text-[11.5px] font-medium text-ink-secondary">
            {t.mode}
          </legend>
          <div className="flex flex-col gap-0.5">
            {modeSelect.options.map((option) => {
              const active = option.value === modeSelect.currentValue
              const locked = readonlyMode && modeSelect.options.length <= 1
              return (
                <button
                  aria-pressed={active}
                  className={`flex h-8 w-full cursor-pointer items-center justify-between gap-2 rounded-[6px] px-2 text-left text-[12.5px] transition-colors enabled:hover:bg-hover disabled:cursor-default disabled:opacity-60 motion-reduce:transition-none ${
                    active
                      ? "bg-active font-medium text-ink-primary"
                      : "text-ink-primary/85 hover:text-ink-primary"
                  }`}
                  data-testid={`composer-mode-option-${option.value}`}
                  disabled={locked}
                  key={option.value}
                  onClick={() => onModeChange(option.value)}
                  type="button"
                >
                  <span className="truncate">{option.label}</span>
                  {active ? (
                    <Check aria-hidden className="shrink-0" size={14} />
                  ) : null}
                </button>
              )
            })}
          </div>
        </fieldset>
      ) : null}

      {!hasEffort && !hasMode ? (
        <div className="px-2.5 py-3 text-[12px] text-ink-muted">
          {t.noExtraOptions}
        </div>
      ) : null}
    </>
  )

  return (
    <div className="relative min-w-0" ref={root}>
      <button
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={t.composerOptions}
        className={`group/model-trigger flex h-7 max-w-full cursor-pointer items-center gap-1.5 rounded-[8px] px-2 text-[13px] font-medium text-ink-primary/85 transition-colors hover:bg-hover hover:text-ink-primary motion-reduce:transition-none ${
          open ? "bg-hover text-ink-primary" : ""
        }`}
        data-access-value={accessSelect?.currentValue}
        data-testid="composer-options-trigger"
        onClick={() => setOpen((prev) => !prev)}
        ref={trigger}
        title={tooltipSummary}
        type="button"
      >
        {providerId ? (
          <AgentIcon agentId={providerId} className="shrink-0" size={15} />
        ) : (
          <SlidersHorizontal
            aria-hidden
            className="shrink-0 text-ink-secondary"
            size={14}
          />
        )}
        <span className="max-w-[200px] truncate">{primaryLabel}</span>
        {effortGlyph ? (
          effortGlyph.special ? (
            <span className="shrink-0 text-[12px] font-normal text-ink-secondary group-hover/model-trigger:text-ink-primary">
              {effortGlyph.special}
            </span>
          ) : (
            <span className="inline-flex shrink-0 items-center text-ink-secondary transition-colors group-hover/model-trigger:text-ink-primary motion-reduce:transition-none">
              <EffortGlyph
                count={effortGlyph.count}
                filled={effortGlyph.filled}
                size={compact ? "xs" : "sm"}
              />
            </span>
          )
        ) : effortLabel ? (
          <span className="shrink-0 text-[12px] font-normal text-ink-secondary group-hover/model-trigger:text-ink-primary">
            {effortLabel}
          </span>
        ) : null}
      </button>

      {open ? (
        <dialog
          aria-label={t.composerOptions}
          className={`absolute inset-auto right-0 bottom-full z-50 m-0 mb-2 overflow-visible rounded-[12px] border border-hairline bg-surface p-0 text-[12.5px] text-ink-primary shadow-popover ${
            docked ? "w-[min(436px,92vw)]" : "w-auto min-w-[240px]"
          }`}
          onKeyDown={(event) => {
            if (isImeCompositionKey(event)) return
            if (event.key === "Escape") {
              event.preventDefault()
              event.stopPropagation()
              if (permissionsOpen) {
                setPermissionsOpen(false)
                permTrigger.current?.focus()
                return
              }
              setOpen(false)
              trigger.current?.focus()
              return
            }
            if (permissionsOpen) return
            const target = event.target
            if (!(target instanceof HTMLElement)) return
            if (modelsCol.current?.contains(target)) {
              if (
                event.key === "ArrowRight" &&
                !(target instanceof HTMLInputElement)
              ) {
                event.preventDefault()
                focusEffortColumn()
                return
              }
              handleArrowNav(event, modelsCol.current)
              return
            }
            if (effortCol.current?.contains(target)) {
              if (event.key === "ArrowLeft" && modelsCol.current) {
                event.preventDefault()
                modelsCol.current
                  .querySelector<HTMLButtonElement>(
                    '[data-testid^="composer-model-option-"]',
                  )
                  ?.focus()
                return
              }
              handleArrowNav(event, effortCol.current)
            }
          }}
          open
          ref={panel}
        >
          {permissionsOnly && accessSelect ? (
            <ComposerPermissionsSection
              accessSelect={accessSelect}
              onAccessChange={onAccessChange}
              onPicked={() => {
                setOpen(false)
                trigger.current?.focus()
              }}
            />
          ) : (
            <div className="flex flex-col">
              <div
                className={
                  docked
                    ? "flex h-[276px] min-h-0 overflow-hidden rounded-t-[11px]"
                    : "flex max-h-[276px] min-h-0 flex-col overflow-y-auto p-1.5"
                }
              >
                {docked && modelSelect ? (
                  <>
                    <div
                      className="flex min-w-0 flex-1 flex-col bg-surface"
                      ref={modelsCol}
                    >
                      {modelSelect.options.length > 4 ? (
                        <div className="flex items-center gap-1.5 border-b border-hairline px-2.5 py-2">
                          <Search
                            aria-hidden
                            className="shrink-0 text-ink-muted"
                            size={13}
                          />
                          <input
                            aria-label={t.searchModels}
                            className="w-full min-w-0 bg-transparent text-[12.5px] text-ink-primary outline-none placeholder:text-ink-muted"
                            onChange={(event) => setQuery(event.target.value)}
                            placeholder={t.searchModels}
                            type="text"
                            value={query}
                          />
                        </div>
                      ) : (
                        <div className="border-b border-hairline px-3 py-2 text-[11.5px] font-medium text-ink-secondary">
                          {t.model}
                        </div>
                      )}
                      <div className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto p-1.5">
                        {filteredModels.map((option) => {
                          const active =
                            option.value === modelSelect.currentValue
                          return (
                            <button
                              aria-pressed={active}
                              className={`flex h-8 w-full shrink-0 cursor-pointer items-center justify-between gap-2 rounded-[6px] px-2 text-left text-[12.5px] transition-colors hover:bg-hover motion-reduce:transition-none ${
                                active
                                  ? "bg-active font-medium text-ink-primary"
                                  : "text-ink-primary/85 hover:text-ink-primary"
                              }`}
                              data-testid={`composer-model-option-${option.value}`}
                              key={option.value}
                              onClick={() => {
                                onModelChange(option.value)
                                if (hasEffort || hasMode) {
                                  requestAnimationFrame(() =>
                                    focusEffortColumn(),
                                  )
                                }
                              }}
                              type="button"
                            >
                              <span className="truncate">{option.label}</span>
                              {active ? (
                                <Check
                                  aria-hidden
                                  className="shrink-0"
                                  size={14}
                                />
                              ) : null}
                            </button>
                          )
                        })}
                        {filteredModels.length === 0 ? (
                          <div className="px-2 py-3 text-[12px] text-ink-muted">
                            {t.noMatches}
                          </div>
                        ) : null}
                      </div>
                    </div>
                    <div
                      className="flex w-44 shrink-0 flex-col border-l border-hairline bg-subtle/45"
                      data-model-picker-effort="true"
                      ref={effortCol}
                    >
                      <div className="truncate border-b border-hairline px-3 py-2 text-[11.5px] font-medium text-ink-secondary">
                        {primaryLabel}
                      </div>
                      <div className="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto p-1.5">
                        {rightColumnBody}
                      </div>
                    </div>
                  </>
                ) : (
                  <div className="flex flex-col gap-1" ref={effortCol}>
                    {rightColumnBody}
                  </div>
                )}
              </div>

              {hasAccess && accessSelect && accessOpt ? (
                <div className="flex items-center justify-end border-t border-hairline bg-subtle/45 px-2.5 py-1.5 rounded-b-[11px]">
                  <div className="relative" ref={permRoot}>
                    <button
                      aria-expanded={permissionsOpen}
                      aria-haspopup="menu"
                      aria-label={`${t.accessLevel}: ${accessOpt.label}`}
                      className={`inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-[6px] px-2 text-[12px] font-medium text-ink-secondary transition-colors hover:bg-hover hover:text-ink-primary motion-reduce:transition-none ${
                        permissionsOpen ? "bg-hover text-ink-primary" : ""
                      }`}
                      data-testid="composer-permissions-trigger"
                      disabled={accessSelect.disabled}
                      onClick={() => setPermissionsOpen((prev) => !prev)}
                      ref={permTrigger}
                      type="button"
                    >
                      {accessOpt.icon}
                      <span>{accessOpt.label}</span>
                      <ChevronUp aria-hidden size={12} />
                    </button>
                    {permissionsOpen ? (
                      <div
                        className="absolute right-0 bottom-full z-50 mb-1.5 rounded-[12px] border border-hairline bg-surface shadow-popover"
                        ref={permPanel}
                      >
                        <ComposerPermissionsSection
                          accessSelect={accessSelect}
                          onAccessChange={onAccessChange}
                          onPicked={() => {
                            setPermissionsOpen(false)
                            permTrigger.current?.focus()
                          }}
                        />
                      </div>
                    ) : null}
                  </div>
                </div>
              ) : null}
            </div>
          )}
        </dialog>
      ) : null}
    </div>
  )
}
