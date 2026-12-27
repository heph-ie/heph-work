import {
  Button,
  SegmentedControl,
  Select,
  SettingsCard,
  type SettingsPageProps,
  SettingsRow,
  SettingsPage as UiSettingsPage,
} from "@heph/ui"
import { Monitor, Moon, Sun } from "lucide-react"
import type { ReactNode } from "react"
import { STREAM_WIDTH_DEFAULT, useApp } from "../app-context.js"
import { dictionaryFor } from "../i18n/index.js"
import { pairId, themeId, themePreview } from "../lib/color-themes.js"
import { DEFAULT_PREFERENCES } from "../lib/preferences.js"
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
  desc: string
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
          <Button variant="ghost" size="sm" onClick={reset}>
            {t.resetDefault}
          </Button>
        )
      }
    >
      {children}
    </SettingsRow>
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

  const languageHelper =
    locale === "zh-CN"
      ? "界面菜单与工作台文案显示语言"
      : "Display language for menus and workbench copy"

  const themeHelper =
    locale === "zh-CN"
      ? theme.mode === "system"
        ? "自动跟随系统外观"
        : theme.mode === "dark"
          ? "始终使用深色外观"
          : "始终使用浅色外观"
      : theme.mode === "system"
        ? "Follows your device appearance"
        : theme.mode === "dark"
          ? "Always use dark appearance"
          : "Always use light appearance"

  return (
    <SettingsPage
      layout="form"
      id="settings-preferences-view"
      title={t.settingsAppearance}
      subtitle={t.settingsAppearanceSubtitle}
    >
      <SettingsCard>
        <PreferenceRow label={t.language} desc={languageHelper}>
          <SegmentedControl
            ariaLabel={t.language}
            onChange={(next) => {
              if (next === locale) return
              setLocale(next)
              showSettingsSaved(toast, dictionaryFor(next).saved)
            }}
            options={[
              { value: "zh-CN", label: "简体中文" },
              { value: "en", label: "English" },
            ]}
            value={locale}
          />
        </PreferenceRow>
        <PreferenceRow label={t.theme} desc={themeHelper}>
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
      </SettingsCard>
      <SettingsCard>
        <PreferenceRow
          label={t.uiDensity}
          desc={t.uiDensityDesc}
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
          desc={t.monoFontSizeDesc}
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
          desc={t.readingWidthDesc}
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
    </SettingsPage>
  )
}
