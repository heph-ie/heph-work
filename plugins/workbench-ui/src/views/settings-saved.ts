import type { ToastController } from "@heph/ui"

export function showSettingsSaved(toast: ToastController, title: string) {
  toast.show({ id: "settings-saved", title, tone: "done", durationMs: 2000 })
}
