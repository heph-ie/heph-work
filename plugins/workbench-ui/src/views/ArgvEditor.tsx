import { Button, Input } from "@heph/ui"
import { Plus, Trash2 } from "lucide-react"
import { useRef } from "react"
import { useApp } from "../app-context.js"

export function ArgvEditor({
  label,
  value,
  onChange,
  disabled,
}: {
  label: string
  value: string[]
  onChange: (args: string[]) => void
  disabled?: boolean
}) {
  const { t } = useApp()
  // Keep the first field ready to type without sending an empty argument.
  const rows = value.length ? value : [""]
  const focusNext = useRef<number | null>(null)
  return (
    <fieldset
      className="min-w-0 space-y-1.5"
      disabled={disabled}
      aria-label={label}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium text-label">{label}</span>
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label={t.addArgument}
          title={t.addArgument}
          onClick={() => {
            focusNext.current = value.length
            onChange([...value, ""])
          }}
        >
          <Plus size={14} />
        </Button>
      </div>
      {rows.map((arg, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: Controlled argv slots are positional and values can repeat.
        <div key={index} className="flex items-center gap-1.5">
          <Input
            ref={(node) => {
              if (node && focusNext.current === index) {
                focusNext.current = null
                node.focus()
              }
            }}
            className="font-mono"
            spellCheck={false}
            autoComplete="off"
            aria-label={`${label} ${index + 1}`}
            value={arg}
            onChange={(event) => onChange(rows.with(index, event.target.value))}
          />
          <Button
            size="icon-sm"
            variant="ghost"
            disabled={!value.length}
            title={t.removeArgument}
            aria-label={`${t.removeArgument} ${index + 1}`}
            onClick={() => onChange(value.filter((_, i) => i !== index))}
          >
            <Trash2 size={14} />
          </Button>
        </div>
      ))}
    </fieldset>
  )
}
