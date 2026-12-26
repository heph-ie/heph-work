import {
  Button,
  Input,
  Kbd,
  SegmentedControl,
  Select,
  SettingsRow,
} from "@heph/ui"
import { useState } from "react"
import { useApp } from "../app-context.js"
import { DEFAULT_PREFERENCES } from "../lib/preferences.js"
import {
  PreferenceRow,
  SettingsCard,
  SettingsPage,
} from "./SettingsPreferencesView.js"
import { useSettingsPreferences } from "./settings-saved.js"

export function SettingsChatView() {
  const { t, client } = useApp()
  const { preferences, savePreference, resetPreference } =
    useSettingsPreferences()
  const shell = preferences.terminalShell
  const [editing, setEditing] = useState(false)
  const custom = editing || !["", "/bin/zsh", "/bin/bash"].includes(shell)
  const [draft, setDraft] = useState(custom ? shell : "")
  async function save(terminalShell: string) {
    setEditing(false)
    setDraft(terminalShell)
    if (terminalShell === shell) return
    savePreference("terminalShell", terminalShell)
    try {
      await client.call("settings.patch", { defaultShell: terminalShell })
    } catch {
      // The local preference also works with daemons without settings.patch.
    }
  }
  const send =
    preferences.sendKey === "enter" ? t.sendKeyEnter : t.sendKeyModEnter
  const shortcuts: Array<{ keys: string[]; label: string }> = [
    { keys: ["⌘", "K"], label: t.shortcutCommandMenu },
    { keys: ["1–9"], label: t.shortcutSelectOption },
    { keys: ["↑", "↓"], label: t.shortcutMoveSelection },
    { keys: ["Esc"], label: t.shortcutCloseCancel },
    { keys: [send], label: t.sendShortcut },
  ]

  return (
    <SettingsPage
      layout="form"
      id="settings-chat-view"
      title={t.settingsChat}
      subtitle={t.settingsChatSubtitle}
    >
      <SettingsCard>
        <PreferenceRow
          label={t.sendShortcut}
          desc={t.sendShortcutDesc}
          reset={
            preferences.sendKey !== DEFAULT_PREFERENCES.sendKey
              ? () => resetPreference("sendKey")
              : undefined
          }
        >
          <SegmentedControl
            ariaLabel={t.sendShortcut}
            value={preferences.sendKey}
            onChange={(sendKey) => savePreference("sendKey", sendKey)}
            options={[
              { value: "enter", label: t.sendKeyEnter },
              { value: "mod-enter", label: t.sendKeyModEnter },
            ]}
          />
        </PreferenceRow>
        <PreferenceRow
          label={t.toolTraceDefault}
          desc={t.toolTraceDefaultDesc}
          reset={
            preferences.toolTraceDefault !==
            DEFAULT_PREFERENCES.toolTraceDefault
              ? () => resetPreference("toolTraceDefault")
              : undefined
          }
        >
          <SegmentedControl
            ariaLabel={t.toolTraceDefault}
            value={preferences.toolTraceDefault}
            onChange={(toolTraceDefault) =>
              savePreference("toolTraceDefault", toolTraceDefault)
            }
            options={[
              { value: "collapsed", label: t.collapsed },
              { value: "expanded", label: t.expanded },
            ]}
          />
        </PreferenceRow>
        <PreferenceRow
          label={t.timeFormat}
          desc={t.timeFormatDesc}
          reset={
            preferences.timeFormat !== DEFAULT_PREFERENCES.timeFormat
              ? () => resetPreference("timeFormat")
              : undefined
          }
        >
          <SegmentedControl
            ariaLabel={t.timeFormat}
            value={preferences.timeFormat}
            onChange={(timeFormat) => savePreference("timeFormat", timeFormat)}
            options={[
              { value: "12h", label: t.timeFormat12h },
              { value: "24h", label: t.timeFormat24h },
            ]}
          />
        </PreferenceRow>
      </SettingsCard>
      <SettingsCard>
        <PreferenceRow
          label={t.terminalDefaultShell}
          desc={t.terminalDefaultShellDesc}
          reset={custom || shell ? () => void save("") : undefined}
        >
          <Select
            ariaLabel={t.terminalDefaultShell}
            value={custom ? "__custom__" : shell}
            options={[
              { value: "", label: t.shellSystemDefault },
              { value: "/bin/zsh", label: "/bin/zsh" },
              { value: "/bin/bash", label: "/bin/bash" },
              { value: "__custom__", label: t.shellCustom },
            ]}
            onChange={(value) => {
              if (value === "__custom__") {
                setEditing(true)
                setDraft("")
              } else void save(value)
            }}
          />
          {custom && (
            <div className="flex w-full items-center gap-2">
              <Input
                className="flex-1 font-mono"
                aria-label={t.shellCustom}
                placeholder={t.shellCustomPlaceholder}
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onEnter={(e) => {
                  if (draft.trim()) {
                    e.preventDefault()
                    void save(draft.trim())
                  }
                }}
              />
              <Button
                size="sm"
                disabled={!draft.trim()}
                onClick={() => void save(draft.trim())}
              >
                {t.save}
              </Button>
            </div>
          )}
        </PreferenceRow>
      </SettingsCard>
      <SettingsCard title={t.shortcuts}>
        {shortcuts.map((entry) => (
          <SettingsRow key={entry.label} label={entry.label}>
            {entry.keys.map((key) => (
              <Kbd key={key}>{key}</Kbd>
            ))}
          </SettingsRow>
        ))}
      </SettingsCard>
    </SettingsPage>
  )
}
