import { Button, Switch } from "@heph/ui"
import { useState } from "react"
import { useApp } from "../app-context.js"
import { playNotificationChime } from "../lib/preferences.js"
import {
  PreferenceRow,
  SettingsCard,
  SettingsPage,
} from "./SettingsPreferencesView.js"
import { useSettingsPreferences } from "./settings-saved.js"

function permissionStatus() {
  return typeof Notification === "undefined" ? null : Notification.permission
}

export function SettingsNotificationsView() {
  const { t } = useApp()
  const { preferences, savePreference } = useSettingsPreferences()
  const [permission, setPermission] = useState(permissionStatus)
  async function request() {
    if (permissionStatus() !== "default") {
      setPermission(permissionStatus())
      return
    }
    try {
      setPermission(await Notification.requestPermission())
    } catch {
      setPermission(permissionStatus())
    }
  }
  const enabled = preferences.notificationsEnabled
  return (
    <SettingsPage
      layout="form"
      id="settings-notifications-view"
      title={t.settingsNotifications}
      subtitle={t.settingsNotificationsSubtitle}
    >
      <SettingsCard>
        {permission && (
          <div className="flex items-center justify-between gap-2 px-4 py-3">
            <span
              role="status"
              className="rounded-full bg-tray px-2 py-1 text-xs text-ink-secondary"
            >
              {permission === "granted"
                ? t.notificationPermissionGranted
                : permission === "denied"
                  ? t.notificationPermissionDenied
                  : t.notificationPermissionDefault}
            </span>
            {permission === "default" && (
              <Button variant="secondary" size="sm" onClick={request}>
                {t.requestNotificationPermission}
              </Button>
            )}
          </div>
        )}
        <PreferenceRow
          label={t.notificationsMaster}
          desc={t.notificationsMasterDesc}
        >
          <Switch
            ariaLabel={t.notificationsMaster}
            checked={enabled}
            onChange={(notificationsEnabled) => {
              savePreference("notificationsEnabled", notificationsEnabled)
              if (notificationsEnabled) void request()
            }}
          />
        </PreferenceRow>
        {(
          ["notifyNeedsYou", "notifyTurnDone", "notifySubagentFail"] as const
        ).map((key) => (
          <PreferenceRow
            key={key}
            label={t[key]}
            desc={t[`${key}Desc`]}
            disabled={!enabled}
          >
            <Switch
              ariaLabel={t[key]}
              disabled={!enabled}
              checked={preferences[key]}
              onChange={(next) => savePreference(key, next)}
            />
          </PreferenceRow>
        ))}
      </SettingsCard>
      <SettingsCard>
        <PreferenceRow
          label={t.notificationSound}
          desc={t.notificationSoundDesc}
        >
          <Button
            variant="secondary"
            size="sm"
            onClick={() => playNotificationChime("info")}
          >
            {t.testSound}
          </Button>
          <Switch
            ariaLabel={t.notificationSound}
            checked={preferences.notificationSound}
            onChange={(notificationSound) =>
              savePreference("notificationSound", notificationSound)
            }
          />
        </PreferenceRow>
      </SettingsCard>
    </SettingsPage>
  )
}
