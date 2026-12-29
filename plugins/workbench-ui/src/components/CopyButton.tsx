import { Button } from "@heph/ui"
import { Check, Copy } from "lucide-react"
import { useEffect, useState } from "react"
import { useApp } from "../app-context.js"

export function CopyButton({
  value,
  label,
}: {
  value: string
  label?: string
}) {
  const { t, toast } = useApp()
  const [copied, setCopied] = useState<string>()
  useEffect(() => {
    if (copied === undefined) return
    const timeout = setTimeout(() => setCopied(undefined), 1600)
    return () => clearTimeout(timeout)
  }, [copied])
  async function copy() {
    try {
      await navigator.clipboard.writeText(value)
      setCopied(value)
    } catch {
      toast.show({ title: t.copyFailed, tone: "fail" })
    }
  }
  const title = copied === value ? t.copied : (label ?? t.copy)
  return (
    <Button
      size="icon-sm"
      variant="ghost"
      aria-label={title}
      title={title}
      onClick={() => void copy()}
    >
      {copied === value ? <Check size={14} /> : <Copy size={14} />}
    </Button>
  )
}
