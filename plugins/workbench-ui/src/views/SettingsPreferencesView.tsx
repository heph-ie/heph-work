import {
  Button,
  Input,
  Kbd,
  SegmentedControl,
  Select,
  SettingsCard,
  SettingsRow,
  Switch,
} from "@heph/ui"
import {
  ChevronRight,
  Monitor,
  Moon,
  RotateCcw,
  Sun,
  Volume2,
} from "lucide-react"
import { type ReactNode, useEffect, useState } from "react"
import { STREAM_WIDTH_DEFAULT, useApp } from "../app-context.js"
import { SettingsPage } from "../components/SettingsPage.js"
import { dictionaryFor } from "../i18n/index.js"
import { pairId, themeId, themePreview } from "../lib/color-themes.js"
import { type CloseBehavior, getDesktopBridge } from "../lib/desktop.js"
import {
  DEFAULT_PREFERENCES,
  playNotificationChime,
} from "../lib/preferences.js"
import { ColorSwatches } from "./ColorSwatches.js"

function PreferenceRow({
  label,
  error,
  reset,
  preference,
  children,
  disabled,
}: {
  label: string
  error?: string
  reset?: () => void
  preference?: keyof typeof DEFAULT_PREFERENCES
  children: ReactNode
  disabled?: boolean
}) {
  const { t, preferences, resetPreference } = useApp()
  const resetAction =
    preference && preferences[preference] !== DEFAULT_PREFERENCES[preference]
      ? () => resetPreference(preference)
      : reset
  return (
    <SettingsRow
      label={label}
      feedback={
        error && (
          <span role="alert" className="text-status-fail-fg">
            {error}
          </span>
        )
      }
      disabled={disabled}
      reset={
        resetAction && (
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={t.resetDefault}
            title={t.resetDefault}
            onClick={resetAction}
          >
            <RotateCcw size={14} />
          </Button>
        )
      }
    >
      {children}
    </SettingsRow>
  )
}

function CloseBehaviorRow() {
  const bridge = getDesktopBridge()
  const { t } = useApp()
  const [error, setError] = useState("")
  const labels = t.desktopClose
  const [behavior, setBehavior] = useState<CloseBehavior>()
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    if (!bridge?.getCloseBehavior || saving) return
    let active = true
    // A remembered choice can change while this page is hidden.
    function refresh() {
      bridge?.getCloseBehavior().then(
        (value) => {
          if (active) setBehavior(value)
        },
        (error) => {
          if (active) setError(String(error))
        },
      )
    }
    refresh()
    function onFocus() {
      setError("")
      refresh()
    }
    window.addEventListener("focus", onFocus)
    return () => {
      active = false
      window.removeEventListener("focus", onFocus)
    }
  }, [bridge, saving])

  if (!bridge || (!behavior && !error)) return null
  return (
    <PreferenceRow label={labels.preference} error={error}>
      {behavior && (
        <Select<CloseBehavior>
          ariaLabel={labels.preference}
          value={behavior}
          disabled={saving}
          options={[
            { value: "ask", label: labels.ask },
            { value: "minimize", label: labels.minimize },
            { value: "quit", label: labels.quit },
          ]}
          onChange={async (value) => {
            setError("")
            setSaving(true)
            try {
              await bridge.setCloseBehavior(value)
              setBehavior(value)
            } catch (error) {
              setError(String(error))
            } finally {
              setSaving(false)
            }
          }}
        />
      )}
    </PreferenceRow>
  )
}

function ColorThemeRow() {
  const {
    availableColorThemes: themes,
    colorTheme,
    setColorTheme,
    t,
    locale,
    navigate,
  } = useApp()
  const zh = locale === "zh-CN"
  const pairs = themes.flatMap((theme) => {
    const value = pairId(theme)
    if (!value || theme.appearance !== "light") return []
    const dark = themes.find(
      (other) => pairId(other) === value && other.appearance === "dark",
    )
    if (!dark) return []
    return [
      {
        value,
        label:
          ((zh && theme.pairLabelZh) || theme.pairLabel || theme.pairId) +
          t.appearanceAutoSuffix,
        icon: (
          <ColorSwatches
            colors={[
              theme.tokens["--bg-canvas"] ?? "#fff",
              dark.tokens["--bg-canvas"] ?? "#000",
            ]}
          />
        ),
      },
    ]
  })
  const variants = themes.map((theme) => ({
    value: themeId(theme),
    label: (zh && theme.labelZh) || theme.label,
    icon: <ColorSwatches colors={themePreview(theme)} />,
  }))
  return (
    <SettingsRow label={t.appearanceColorTheme}>
      {themes.length === 0 && (
        <Button
          variant="ghost"
          size="sm"
          onClick={() =>
            navigate({ kind: "settings-plugins", initialTab: "discover" })
          }
        >
          {t.discover}
        </Button>
      )}
      <Select
        testId="color-theme"
        ariaLabel={t.appearanceColorTheme}
        value={colorTheme}
        options={[
          { value: "default", label: t.appearanceDefaultTheme },
          ...pairs,
          ...variants,
        ]}
        onChange={setColorTheme}
      />
    </SettingsRow>
  )
}

export function SettingsPreferencesView() {
  const {
    t,
    locale,
    setLocale,
    theme,
    streamWidth,
    setStreamWidth,
    preferences,
    updatePreferences,
  } = useApp()
  const widthPreset =
    streamWidth === "full"
      ? "full"
      : streamWidth === STREAM_WIDTH_DEFAULT
        ? "standard"
        : streamWidth === 1120
          ? "wide"
          : ""

  return (
    <SettingsPage
      layout="form"
      id="settings-preferences-view"
      title={t.generalAppearance}
    >
      <SettingsCard title={t.settingsGeneral}>
        <PreferenceRow label={t.language}>
          <SegmentedControl
            ariaLabel={t.language}
            onChange={(next) => {
              if (next === locale) return
              setLocale(next)
            }}
            options={[
              { value: "zh-CN", label: dictionaryFor("zh-CN").languageName },
              { value: "en", label: dictionaryFor("en").languageName },
            ]}
            value={locale}
          />
        </PreferenceRow>
        <PreferenceRow label={t.timeFormat} preference="timeFormat">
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
        <CloseBehaviorRow />
      </SettingsCard>
      <SettingsCard title={t.settingsAppearance}>
        <PreferenceRow label={t.theme}>
          <SegmentedControl
            ariaLabel={t.theme}
            onChange={(next) => {
              if (next === theme.mode) return
              theme.setMode(next)
            }}
            options={[
              {
                value: "system",
                label: t.themeSystem,
                icon: <Monitor aria-hidden size={13} strokeWidth={1.75} />,
              },
              {
                value: "light",
                label: t.themeLight,
                icon: <Sun aria-hidden size={13} strokeWidth={1.75} />,
              },
              {
                value: "dark",
                label: t.themeDark,
                icon: <Moon aria-hidden size={13} strokeWidth={1.75} />,
              },
            ]}
            value={theme.mode}
          />
        </PreferenceRow>
        <ColorThemeRow />
        <PreferenceRow label={t.uiDensity} preference="density">
          <SegmentedControl
            ariaLabel={t.uiDensity}
            value={preferences.density}
            onChange={(density) => updatePreferences({ density })}
            options={[
              { value: "compact", label: t.densityCompact },
              { value: "default", label: t.densityDefault },
              { value: "comfortable", label: t.densityComfortable },
            ]}
          />
        </PreferenceRow>
        <PreferenceRow label={t.monoFontSize} preference="monoFontSize">
          <SegmentedControl
            ariaLabel={t.monoFontSize}
            value={String(preferences.monoFontSize)}
            options={([12, 13, 14, 15] as const).map((size) => ({
              value: String(size),
              label: `${size}px`,
            }))}
            onChange={(value) =>
              updatePreferences({
                monoFontSize: Number(value) as typeof preferences.monoFontSize,
              })
            }
          />
        </PreferenceRow>
        <PreferenceRow
          label={t.readingWidth}
          reset={
            streamWidth !== STREAM_WIDTH_DEFAULT
              ? () => setStreamWidth(STREAM_WIDTH_DEFAULT)
              : undefined
          }
        >
          {widthPreset === "" && (
            <span className="font-mono text-[12px] text-ink-secondary">
              {streamWidth}px
            </span>
          )}
          <SegmentedControl
            ariaLabel={t.readingWidth}
            onChange={(next) => {
              if (next === widthPreset) return
              setStreamWidth(
                next === "full"
                  ? "full"
                  : next === "wide"
                    ? 1120
                    : STREAM_WIDTH_DEFAULT,
              )
            }}
            options={[
              { value: "standard", label: t.widthStandard },
              { value: "wide", label: t.widthWide },
              { value: "full", label: t.widthFull },
            ]}
            value={widthPreset}
          />
        </PreferenceRow>
      </SettingsCard>
      <ChatPreferences />
      <NotificationPreferences />
      <TerminalPreferences />
      <KeyboardShortcuts />
    </SettingsPage>
  )
}

function ChatPreferences() {
  const { t, preferences, updatePreferences } = useApp()
  return (
    <SettingsCard title={t.settingsChat}>
      <PreferenceRow label={t.sendShortcut} preference="sendKey">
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
      <PreferenceRow label={t.toolTraceDefault} preference="toolTraceDefault">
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
    </SettingsCard>
  )
}

function TerminalPreferences() {
  const { t, client, preferences, updatePreferences } = useApp()
  const shell = preferences.terminalShell
  const [draft, setDraft] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState("")
  const custom =
    draft !== null || !["", "/bin/zsh", "/bin/bash"].includes(shell)
  const path = draft ?? shell
  const dirty = path !== shell
  const canSave =
    dirty && path.trim() !== "" && path.trim() !== shell && !saving

  function edit(next: string | null) {
    setError("")
    setDraft(next)
  }

  async function save(terminalShell: string) {
    if (saving) return
    if (terminalShell === shell) return edit(null)
    setSaving(true)
    setError("")
    try {
      await client.call("settings.patch", { defaultShell: terminalShell })
      updatePreferences({ terminalShell })
      setDraft(null)
    } catch (error) {
      setError(String(error))
    } finally {
      setSaving(false)
    }
  }

  return (
    <SettingsCard title={t.terminal}>
      <PreferenceRow
        label={t.terminalDefaultShell}
        reset={custom || shell ? () => void save("") : undefined}
        disabled={saving}
        error={error}
      >
        <Select
          ariaLabel={t.terminalDefaultShell}
          value={custom ? "__custom__" : shell}
          disabled={saving}
          options={[
            { value: "", label: t.shellSystemDefault },
            { value: "/bin/zsh", label: "/bin/zsh" },
            { value: "/bin/bash", label: "/bin/bash" },
            { value: "__custom__", label: t.shellCustom },
          ]}
          onChange={(value) => {
            if (value === "__custom__") edit("")
            else void save(value)
          }}
        />
      </PreferenceRow>
      {custom && (
        <SettingsRow layout="stacked" label={t.shellCustom}>
          <Input
            className="w-full font-mono"
            aria-label={t.shellCustom}
            placeholder={t.shellCustomPlaceholder}
            value={path}
            disabled={saving}
            onChange={(e) => edit(e.target.value)}
            onEnter={(e) => {
              e.preventDefault()
              if (canSave) void save(path.trim())
            }}
          />
          {dirty && (
            <div className="flex justify-end gap-2">
              <Button
                size="sm"
                variant="ghost"
                disabled={saving}
                onClick={() => edit(null)}
              >
                {t.cancel}
              </Button>
              <Button
                size="sm"
                disabled={!canSave}
                onClick={() => void save(path.trim())}
              >
                {saving ? t.saving : t.save}
              </Button>
            </div>
          )}
        </SettingsRow>
      )}
    </SettingsCard>
  )
}

function KeyboardShortcuts() {
  const { t } = useApp()
  const shortcuts: Array<{ keys: string[]; label: string }> = [
    { keys: ["⌘", "K"], label: t.shortcutCommandMenu },
    { keys: ["1–9"], label: t.shortcutSelectOption },
    { keys: ["↑", "↓"], label: t.shortcutMoveSelection },
    { keys: ["Esc"], label: t.shortcutCloseCancel },
  ]

  return (
    <SettingsCard>
      <details className="group">
        <summary className="flex cursor-pointer list-none items-center justify-between px-4 py-3 font-medium">
          {t.shortcuts}
          <ChevronRight
            size={14}
            aria-hidden
            className="group-open:rotate-90"
          />
        </summary>
        {shortcuts.map((entry) => (
          <SettingsRow key={entry.label} label={entry.label}>
            {entry.keys.map((key) => (
              <Kbd key={key}>{key}</Kbd>
            ))}
          </SettingsRow>
        ))}
      </details>
    </SettingsCard>
  )
}

function permissionStatus() {
  if (getDesktopBridge()?.notify) return null
  return typeof Notification === "undefined" ? null : Notification.permission
}

function NotificationPreferences() {
  const { t, preferences, updatePreferences } = useApp()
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
    <SettingsCard title={t.settingsNotifications}>
      {permission && permission !== "granted" && (
        <div className="flex items-center justify-between gap-2 px-4 py-3">
          <span
            role="status"
            className="rounded-full bg-tray px-2 py-1 text-xs text-ink-secondary"
          >
            {permission === "denied"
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
      <PreferenceRow label={t.notificationsMaster}>
        <Switch
          ariaLabel={t.notificationsMaster}
          checked={enabled}
          onChange={(notificationsEnabled) => {
            updatePreferences({ notificationsEnabled })
            if (notificationsEnabled) void request()
          }}
        />
      </PreferenceRow>
      {(
        ["notifyNeedsYou", "notifyTurnDone", "notifySubagentFail"] as const
      ).map((key) => (
        <PreferenceRow key={key} label={t[key]} disabled={!enabled}>
          <Switch
            ariaLabel={t[key]}
            disabled={!enabled}
            checked={preferences[key]}
            onChange={(next) => updatePreferences({ [key]: next })}
          />
        </PreferenceRow>
      ))}
      {getDesktopBridge()?.setBadgeCount && (
        <PreferenceRow label={t.dockBadgeEnabled}>
          <Switch
            ariaLabel={t.dockBadgeEnabled}
            checked={preferences.dockBadgeEnabled}
            onChange={(next) => updatePreferences({ dockBadgeEnabled: next })}
          />
        </PreferenceRow>
      )}
      <PreferenceRow label={t.notificationSound}>
        <Button
          variant="secondary"
          size="icon-sm"
          aria-label={t.testSound}
          title={t.testSound}
          onClick={() => playNotificationChime("info")}
        >
          <Volume2 size={14} />
        </Button>
        <Switch
          ariaLabel={t.notificationSound}
          checked={preferences.notificationSound}
          onChange={(notificationSound) =>
            updatePreferences({ notificationSound })
          }
        />
      </PreferenceRow>
    </SettingsCard>
  )
}
