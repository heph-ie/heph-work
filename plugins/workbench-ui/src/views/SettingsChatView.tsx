import { useState } from "react"
import { useApp } from "../app-context.js"
import { isImeCompositionKey } from "../lib/ime.js"
import { DEFAULT_PREFERENCES } from "../lib/preferences.js"
import { Button } from "../primitives/Button.js"
import { SegmentedControl } from "../primitives/SegmentedControl.js"
import {
  PreferenceRow,
  SettingsCard,
  SettingsPage,
} from "./SettingsPreferencesView.js"

export function SettingsChatView() {
  const { preferences, updatePreferences, resetPreference, t, client } =
    useApp()
  const shell = preferences.terminalShell
  const [editing, setEditing] = useState(false)
  const custom = editing || !["", "/bin/zsh", "/bin/bash"].includes(shell)
  const [draft, setDraft] = useState(custom ? shell : "")
  async function save(terminalShell: string) {
    updatePreferences({ terminalShell })
    setEditing(false)
    setDraft(terminalShell)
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
            onChange={(sendKey) => updatePreferences({ sendKey })}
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
              updatePreferences({ toolTraceDefault })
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
            onChange={(timeFormat) => updatePreferences({ timeFormat })}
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
          <select
            className="rounded-lg bg-surface px-3 py-1.5 text-sm text-ink-primary shadow-hairline"
            aria-label={t.terminalDefaultShell}
            value={custom ? "__custom__" : shell}
            onChange={(e) => {
              const value = e.target.value
              if (value === "__custom__") {
                setEditing(true)
                setDraft("")
              } else void save(value)
            }}
          >
            <option value="">{t.shellSystemDefault}</option>
            <option>/bin/zsh</option>
            <option>/bin/bash</option>
            <option value="__custom__">{t.shellCustom}</option>
          </select>
          {custom && (
            <div className="flex w-full items-center gap-2">
              <input
                className="min-w-0 flex-1 rounded-lg bg-surface px-3 py-2 font-mono text-xs text-ink-primary shadow-hairline"
                aria-label={t.shellCustom}
                placeholder={t.shellCustomPlaceholder}
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (isImeCompositionKey(e)) return
                  if (e.key === "Enter" && draft.trim()) {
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
      <section className="overflow-hidden rounded-[12px] bg-surface shadow-hairline">
        <div className="border-b border-hairline px-4 py-2.5 text-[12px] font-medium text-ink-muted">
          {t.shortcuts}
        </div>
        <div>
          {shortcuts.map((entry) => (
            <div
              className="flex items-center justify-between border-b border-hairline px-4 py-2.5 last:border-b-0"
              key={entry.label}
            >
              <span className="text-[13px] text-ink-secondary">
                {entry.label}
              </span>
              <span className="inline-flex items-center gap-1 font-mono text-[11px] text-ink-primary">
                {entry.keys.map((key) => (
                  <kbd
                    className="inline-flex h-5 min-w-5 items-center justify-center rounded-[5px] bg-tray px-1.5 shadow-hairline"
                    key={key}
                  >
                    {key}
                  </kbd>
                ))}
              </span>
            </div>
          ))}
        </div>
      </section>
    </SettingsPage>
  )
}
