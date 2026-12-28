import { useConfirm } from "@heph/ui"
import type { ReactNode } from "react"
import { useApp } from "../app-context.js"

export function useDangerConfirm() {
  const confirm = useConfirm()
  const { t } = useApp()
  return (title: string, confirmLabel: string, description?: ReactNode) =>
    confirm({
      title,
      description,
      confirmLabel,
      cancelLabel: t.cancel,
      closeLabel: t.close,
      tone: "danger",
    })
}
