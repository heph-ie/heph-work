import { Monitor, Moon, Sun } from "lucide-react"
import type { ReactNode } from "react"
import { STREAM_WIDTH_DEFAULT, useApp } from "../app-context.js"
import { DEFAULT_PREFERENCES } from "../lib/preferences.js"
import { SegmentedControl } from "../primitives/SegmentedControl.js"

export function SettingsPage({
  id,
  title,
  subtitle,
  children,
}: {
  id: string
  title: string
  subtitle: string
  children: ReactNode
}) {
  return (
    <div
      data-testid={id}
      className="min-h-0 flex-1 overflow-y-auto bg-surface px-8 py-8"
    >
      <div className="mx-auto flex w-full max-w-[680px] flex-col gap-7">
        <header>
          <h1 className="text-[20px] font-semibold tracking-tight text-ink-primary">
            {title}
          </h1>
          <p className="mt-1 text-[13px] text-ink-secondary">{subtitle}</p>
        </header>
        {children}
      </div>
    </div>
  )
}

export function SettingsCard({ children }: { children: ReactNode }) {
  return (
    <section className="divide-y divide-hairline rounded-xl bg-surface shadow-hairline">
      {children}
    </section>
  )
}

export function PreferenceRow({
  label,
  desc,
  reset,
  children,
  disabled = false,
}: {
  label: string
  desc: string
  reset?: () => void
  children: ReactNode
  disabled?: boolean
}) {
  const { t } = useApp()
  return (
    <div
      className={`flex flex-wrap items-center justify-between gap-3 px-4 py-3.5 ${disabled ? "opacity-50" : ""}`}
    >
      <div className="min-w-[180px] flex-1">
        <div className="text-[13.5px] font-medium text-ink-primary">
          {label}
          {reset && (
            <button
              type="button"
              className="ml-2 text-xs text-ink-muted hover:text-ink-primary"
              onClick={reset}
            >
              {t.resetDefault}
            </button>
          )}
        </div>
        <div className="mt-0.5 text-xs text-ink-muted">{desc}</div>
      </div>
      {children}
    </div>
  )
}

export function SettingsPreferencesView() {
  const {
    preferences,
    updatePreferences,
    resetPreference,
    t,
    locale,
    setLocale,
    theme,
    streamWidth,
    setStreamWidth,
  } = useApp()

  const widthPreset: "standard" | "wide" | "full" =
    streamWidth === "full" ? "full" : streamWidth >= 1000 ? "wide" : "standard"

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
      id="settings-preferences-view"
      title={t.settingsAppearance}
      subtitle={t.settingsAppearanceSubtitle}
    >
      <SettingsCard>
        <PreferenceRow label={t.language} desc={languageHelper}>
          <SegmentedControl
            ariaLabel={t.language}
            onChange={setLocale}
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
            onChange={(next) => theme.setMode(next)}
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
            onChange={(density) => updatePreferences({ density })}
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
              updatePreferences({
                monoFontSize: Number(value) as typeof preferences.monoFontSize,
              })
            }
          />
        </PreferenceRow>
        <PreferenceRow
          label={t.readingWidth}
          desc={t.readingWidthDesc}
          reset={
            streamWidth !== STREAM_WIDTH_DEFAULT
              ? () => setStreamWidth(STREAM_WIDTH_DEFAULT)
              : undefined
          }
        >
          <SegmentedControl
            ariaLabel={t.readingWidth}
            onChange={(next) => {
              if (next === "full") {
                setStreamWidth("full")
              } else if (next === "wide") {
                setStreamWidth(1120)
              } else {
                setStreamWidth(820)
              }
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
