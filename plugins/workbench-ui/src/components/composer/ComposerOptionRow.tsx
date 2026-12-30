import type { ReactNode } from "react"

function revealSelection(node: HTMLButtonElement | null) {
  node?.scrollIntoView?.({ block: "nearest" })
}

export function ComposerOptionRow({
  selected,
  spread,
  ...props
}: {
  id: string
  selected: boolean
  spread?: boolean
  children: ReactNode
  onClick(): void
  onMouseEnter(): void
}) {
  return (
    <button
      {...props}
      aria-selected={selected}
      className={`flex w-full cursor-pointer items-center gap-2 rounded-option px-2.5 py-1.5 text-left text-compact transition-colors ${spread ? "justify-between" : ""} ${
        selected
          ? "bg-hover text-ink-primary"
          : "text-ink-secondary hover:bg-hover hover:text-ink-primary"
      }`}
      ref={selected ? revealSelection : undefined}
      onMouseDown={(event) => event.preventDefault()}
      role="option"
      type="button"
    />
  )
}
