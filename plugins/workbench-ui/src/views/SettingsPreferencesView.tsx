import {
  Button,
  Input,
  Kbd,
  SegmentedControl,
  Select,
  SettingsCard,
  type SettingsPageProps,
  SettingsRow,
  Switch,
  SettingsPage as UiSettingsPage,
} from "@heph/ui"
import { Monitor, Moon, RotateCcw, Sun, Volume2 } from "lucide-react"
import { type ReactNode, useEffect, useState } from "react"
import { STREAM_WIDTH_DEFAULT, useApp } from "../app-context.js"
import { dictionaryFor } from "../i18n/index.js"
import { pairId, themeId, themePreview } from "../lib/color-themes.js"
import { type CloseBehavior, getDesktopBridge } from "../lib/desktop.js"
import {
  DEFAULT_PREFERENCES,
  playNotificationChime,
} from "../lib/preferences.js"
import { ColorSwatches } from "./ColorSwatches.js"
import { showSettingsSaved, useSettingsPreferences } from "./settings-saved.js"

export { SettingsCard }

// Reserve space above the scroll viewport for RightEdgeChrome.
export function SettingsPage({
  id,
  contentTestId,
  ...props
}: SettingsPageProps & { id: string; contentTestId?: string }) {
  return (
    <div
      data-testid={id}
      className="min-h-0 min-w-0 flex-1 pt-8 text-ui text-ink-primary"
    >
      <div data-testid={contentTestId} className="h-full min-h-0">
        <UiSettingsPage {...props} />
      </div>
    </div>
  )
}

export function PreferenceRow({
  label,
  desc,
  reset,
  children,
  disabled,
}: {
  label: string
  desc?: string
  reset?: () => void
  children: ReactNode
  disabled?: boolean
}) {
  const { t } = useApp()
  return (
    <SettingsRow
      label={label}
      description={desc}
      disabled={disabled}
      reset={
        reset && (
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={t.resetDefault}
            title={t.resetDefault}
            onClick={reset}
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
  const { t, toast } = useApp()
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
          if (active) toast.show({ tone: "fail", title: String(error) })
        },
      )
    }
    refresh()
    window.addEventListener("focus", refresh)
    return () => {
      active = false
      window.removeEventListener("focus", refresh)
    }
  }, [bridge, saving, toast])

  if (!bridge || !behavior) return null
  return (
    <PreferenceRow label={labels.preference}>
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
          setSaving(true)
          try {
            await bridge.setCloseBehavior(value)
            setBehavior(value)
            showSettingsSaved(toast, t.saved)
          } catch (error) {
            toast.show({ tone: "fail", title: String(error) })
          } finally {
            setSaving(false)
          }
        }}
      />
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
    toast,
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
        onChange={(next) => {
          setColorTheme(next)
          showSettingsSaved(toast, t.saved)
        }}
      />
    </SettingsRow>
  )
}

export function SettingsPreferencesView() {
  const { toast, t, locale, setLocale, theme, streamWidth, setStreamWidth } =
    useApp()

  const { preferences, savePreference, resetPreference } =
    useSettingsPreferences()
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
      <SettingsCard>
        <PreferenceRow label={t.language}>
          <SegmentedControl
            ariaLabel={t.language}
            onChange={(next) => {
              if (next === locale) return
              setLocale(next)
              showSettingsSaved(toast, dictionaryFor(next).saved)
            }}
            options={[
              { value: "zh-CN", label: dictionaryFor("zh-CN").languageName },
              { value: "en", label: dictionaryFor("en").languageName },
            ]}
            value={locale}
          />
        </PreferenceRow>
        <PreferenceRow label={t.theme}>
          <SegmentedControl
            ariaLabel={t.theme}
            onChange={(next) => {
              if (next === theme.mode) return
              theme.setMode(next)
              showSettingsSaved(toast, t.saved)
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
        <CloseBehaviorRow />
      </SettingsCard>
      <SettingsCard>
        <PreferenceRow
          label={t.uiDensity}
          reset={
            preferences.density !== DEFAULT_PREFERENCES.density
              ? () => resetPreference("density")
              : undefined
          }
        >
          <SegmentedControl
            ariaLabel={t.uiDensity}
            value={preferences.density}
            onChange={(density) => savePreference("density", density)}
            options={[
              { value: "compact", label: t.densityCompact },
              { value: "default", label: t.densityDefault },
              { value: "comfortable", label: t.densityComfortable },
            ]}
          />
        </PreferenceRow>
        <PreferenceRow
          label={t.monoFontSize}
          reset={
            preferences.monoFontSize !== DEFAULT_PREFERENCES.monoFontSize
              ? () => resetPreference("monoFontSize")
              : undefined
          }
        >
          <SegmentedControl
            ariaLabel={t.monoFontSize}
            value={String(preferences.monoFontSize)}
            options={([12, 13, 14, 15] as const).map((size) => ({
              value: String(size),
              label: `${size}px`,
            }))}
            onChange={(value) =>
              savePreference(
                "monoFontSize",
                Number(value) as typeof preferences.monoFontSize,
              )
            }
          />
        </PreferenceRow>
        <PreferenceRow
          label={t.readingWidth}
          reset={
            streamWidth !== STREAM_WIDTH_DEFAULT
              ? () => {
                  setStreamWidth(STREAM_WIDTH_DEFAULT)
                  showSettingsSaved(toast, t.saved)
                }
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
              showSettingsSaved(toast, t.saved)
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
    </SettingsPage>
  )
}
function ChatPreferences() {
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

  const shortcuts: Array<{ keys: string[]; label: string }> = [
    { keys: ["⌘", "K"], label: t.shortcutCommandMenu },
    { keys: ["1–9"], label: t.shortcutSelectOption },
    { keys: ["↑", "↓"], label: t.shortcutMoveSelection },
    { keys: ["Esc"], label: t.shortcutCloseCancel },
  ]

  return (
    <>
      {" "}
      <SettingsCard title={t.settingsChat}>
        <PreferenceRow
          label={t.sendShortcut}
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
    </>
  )
}
function permissionStatus() {
  if (getDesktopBridge()?.notify) return null
  return typeof Notification === "undefined" ? null : Notification.permission
}

function NotificationPreferences() {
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
    <>
      {" "}
      <SettingsCard title={t.settingsNotifications}>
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
        <PreferenceRow label={t.notificationsMaster}>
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
          <PreferenceRow key={key} label={t[key]} disabled={!enabled}>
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
        <PreferenceRow label={t.dockBadgeEnabled}>
          <Switch
            ariaLabel={t.dockBadgeEnabled}
            checked={preferences.dockBadgeEnabled}
            onChange={(next) => savePreference("dockBadgeEnabled", next)}
          />
        </PreferenceRow>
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
              savePreference("notificationSound", notificationSound)
            }
          />
        </PreferenceRow>
      </SettingsCard>
    </>
  )
}
