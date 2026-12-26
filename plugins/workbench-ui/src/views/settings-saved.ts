import { useApp } from "../app-context.js"
import type { DevicePreferences } from "../lib/preferences.js"
import type { ToastController } from "../primitives/Toaster.js"

export function showSettingsSaved(toast: ToastController, title: string) {
  toast.show({ id: "settings-saved", title, tone: "done", durationMs: 2000 })
}

// Keep feedback local to explicit Settings actions, outside app hydration.
export function useSettingsPreferences() {
  const { preferences, updatePreferences, resetPreference, toast, t } = useApp()

  function savePreference<K extends keyof DevicePreferences>(
    key: K,
    value: DevicePreferences[K],
  ) {
    if (preferences[key] === value) return
    updatePreferences({ [key]: value })
    showSettingsSaved(toast, t.saved)
  }

  function reset(key: keyof DevicePreferences) {
    resetPreference(key)
    showSettingsSaved(toast, t.saved)
  }

  return { preferences, savePreference, resetPreference: reset }
}
