import { Check, Copy } from "lucide-react"
import { useEffect, useState } from "react"
import { Button } from "./Button.js"

export function CopyButton({
  value,
  label,
  ariaLabel = label,
  copiedLabel,
  onCopied,
  onError,
}: {
  value: string
  label: string
  ariaLabel?: string
  copiedLabel?: string
  onCopied?: () => void
  onError: (error: unknown) => void
}) {
  const [copied, setCopied] = useState<string>()
  useEffect(() => {
    if (copied === undefined) return
    const timeout = setTimeout(() => setCopied(undefined), 1600)
    return () => clearTimeout(timeout)
  }, [copied])
  async function copy() {
    try {
      await navigator.clipboard.writeText(value)
      if (copiedLabel) setCopied(value)
      onCopied?.()
    } catch (error) {
      onError(error)
    }
  }
  const feedback = copied === value ? copiedLabel : undefined
  return (
    <Button
      size="icon-sm"
      variant="ghost"
      aria-label={feedback ?? ariaLabel}
      title={feedback ?? label}
      onClick={() => void copy()}
    >
      {feedback ? <Check size={14} /> : <Copy size={14} />}
    </Button>
  )
}
