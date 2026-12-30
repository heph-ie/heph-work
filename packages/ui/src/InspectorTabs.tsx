import { X } from "lucide-react"
import { type ReactNode, useEffect, useRef } from "react"

interface InspectorTabsProps {
  overviewIcon: ReactNode
  overviewLabel: string
  overviewTestId: string
  itemTestId: string
  closeLabel: string
  tabs: readonly {
    key: string
    title: string
    label: ReactNode
    icon: ReactNode
    suffix?: ReactNode
  }[]
  selected?: string
  onSelect: (key?: string) => void
  onClose: (index: number) => void
  children?: ReactNode
}

export function InspectorTabs({
  overviewIcon,
  overviewLabel,
  overviewTestId,
  itemTestId,
  closeLabel,
  tabs,
  selected,
  onSelect,
  onClose,
  children,
}: InspectorTabsProps) {
  const activeRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (selected)
      activeRef.current?.scrollIntoView?.({
        block: "nearest",
        inline: "nearest",
      })
  }, [selected])

  return (
    <header className="flex h-[46px] shrink-0 items-center gap-1 border-b border-hairline bg-tray/35 pl-2.5 pr-2">
      <button
        type="button"
        data-testid={overviewTestId}
        aria-label={overviewLabel}
        title={overviewLabel}
        aria-pressed={!selected}
        onClick={() => onSelect()}
        className={`inline-flex h-[30px] shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-[8px] text-[12.5px] leading-none transition-all duration-[var(--t-fast)] ${
          !selected
            ? "bg-surface px-2.5 font-medium text-ink-primary shadow-pill"
            : "w-[30px] text-ink-muted hover:bg-hover hover:text-ink-primary"
        }`}
      >
        {overviewIcon}
        {!selected ? <span>{overviewLabel}</span> : null}
      </button>
      <div className="flex h-full min-w-0 flex-1 items-center gap-1 overflow-x-auto px-0.5 py-1.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        {tabs.map(({ key, title, label, icon, suffix }, index) => {
          const active = selected === key
          return (
            <div
              key={key}
              ref={active ? activeRef : null}
              className={`group flex h-[30px] shrink-0 items-center rounded-[8px] transition-all duration-[var(--t-fast)] ${
                active
                  ? "bg-surface text-ink-primary shadow-pill"
                  : "text-ink-muted hover:bg-hover hover:text-ink-primary"
              }`}
            >
              <button
                type="button"
                data-testid={itemTestId}
                title={title}
                aria-pressed={active}
                onClick={() => onSelect(key)}
                className={`flex h-full max-w-[152px] cursor-pointer items-center gap-1.5 pl-2.5 pr-1 text-[12.5px] leading-none ${
                  active ? "font-medium text-ink-primary" : "text-inherit"
                }`}
              >
                {icon}
                <span className="truncate">{label}</span>
                {suffix}
              </button>
              <button
                type="button"
                aria-label={`${closeLabel} ${title}`}
                title={closeLabel}
                className={`mr-1 grid size-5 shrink-0 cursor-pointer place-items-center rounded-[5px] text-ink-muted transition-colors hover:bg-hover hover:text-ink-primary ${
                  active
                    ? "opacity-75 hover:opacity-100"
                    : "opacity-55 group-hover:opacity-100"
                }`}
                onClick={() => onClose(index)}
              >
                <X aria-hidden size={12} strokeWidth={1.75} />
              </button>
            </div>
          )
        })}
      </div>
      {children}
      <div
        aria-hidden="true"
        className="w-[74px] shrink-0"
        style={{ marginRight: "var(--heph-edge-extra, 0px)" }}
      />
    </header>
  )
}
