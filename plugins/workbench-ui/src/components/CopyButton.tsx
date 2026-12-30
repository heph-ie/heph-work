import { CopyButton as ClipboardButton } from "@heph/ui"
import { useApp } from "../app-context.js"

export function CopyButton({
  value,
  label,
}: {
  value: string
  label?: string
}) {
  const { t, toast } = useApp()
  return (
    <ClipboardButton
      value={value}
      label={label ?? t.copy}
      copiedLabel={t.copied}
      onError={() => toast.show({ title: t.copyFailed, tone: "fail" })}
    />
  )
}
