import { encodeWorkspaceFileUri } from "@heph/plugin-sdk/client"
import type { ResolvedPluginTheme } from "@heph/plugin-sdk/schema"
import { ConfirmProvider } from "@heph/ui"
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react"
import type { UiService } from "./client-kernel.js"
import { useStore } from "./hooks.js"
import {
  type Dictionary,
  dictionaryFor,
  LOCALE_STORAGE_KEY,
  type Locale,
  readStoredLocale,
} from "./i18n/index.js"
import { TypedStorage } from "./lib/async-resource.js"
import {
  applyColorTheme,
  fixedAppearance,
  pairId,
  themeId,
} from "./lib/color-themes.js"
import {
  DEFAULT_PREFERENCES,
  type DevicePreferences,
  dispatchDesktopNotification,
  readPreferences,
  writePreferences,
} from "./lib/preferences.js"
import { isSettingsRoute } from "./lib/project-helpers.js"
import type { LayoutState, NavService } from "./nav.js"
import {
  createToastController,
  type ToastController,
} from "./primitives/Toaster.js"
import type { InspectorState, MainRoute } from "./routes.js"
import type { DaemonRpcClient } from "./rpc-client.js"
import { createStore, type Store, type WorkbenchStores } from "./stores.js"

export type {
  InspectorState,
  MainRoute,
} from "./routes.js"

export type SidebarMode = "main" | "settings"

export const SIDEBAR_WIDTH_STORAGE_KEY = "heph.sidebarWidth"
export const SIDEBAR_WIDTH_MIN = 224
export const SIDEBAR_WIDTH_DEFAULT = 280
export const SIDEBAR_WIDTH_MAX = 420
export const SIDEBAR_COMPACT_THRESHOLD = 256
export function clampSidebarWidth(width: number): number {
  return Number.isFinite(width)
    ? Math.min(
        SIDEBAR_WIDTH_MAX,
        Math.max(SIDEBAR_WIDTH_MIN, Math.round(width)),
      )
    : SIDEBAR_WIDTH_DEFAULT
}
function readSidebarWidth() {
  return TypedStorage.get(
    SIDEBAR_WIDTH_STORAGE_KEY,
    (raw) =>
      raw.trim() ? clampSidebarWidth(Number(raw)) : SIDEBAR_WIDTH_DEFAULT,
    SIDEBAR_WIDTH_DEFAULT,
  )
}
export type StreamWidth = number | "full"

export const STREAM_WIDTH_STORAGE_KEY = "heph.streamWidth"
export const STREAM_WIDTH_DEFAULT = 820
export const STREAM_WIDTH_MIN = 820
export const STREAM_WIDTH_MAX = 2400

export function clampStreamWidth(width: number): number {
  if (!Number.isFinite(width)) {
    return STREAM_WIDTH_DEFAULT
  }
  return Math.min(
    STREAM_WIDTH_MAX,
    Math.max(STREAM_WIDTH_MIN, Math.round(width)),
  )
}

function readStoredStreamWidth(): StreamWidth {
  return TypedStorage.get<StreamWidth>(
    STREAM_WIDTH_STORAGE_KEY,
    (raw) =>
      raw === "full" ? "full" : clampStreamWidth(Number.parseFloat(raw)),
    STREAM_WIDTH_DEFAULT,
  )
}
function persistStreamWidth(next: StreamWidth) {
  TypedStorage.set(
    STREAM_WIDTH_STORAGE_KEY,
    next === "full" ? "full" : String(clampStreamWidth(next)),
  )
}
export const THEME_STORAGE_KEY = "heph.theme"

function readStoredThemeMode(): ThemeControl["mode"] {
  return TypedStorage.get<ThemeControl["mode"]>(
    THEME_STORAGE_KEY,
    (raw) => (raw === "light" || raw === "dark" ? raw : "system"),
    "system",
  )
}
function systemThemeQuery() {
  return window.matchMedia?.("(prefers-color-scheme: dark)")
}

export function initialTheme() {
  const mode = readStoredThemeMode()
  if (mode !== "system") return mode
  return systemThemeQuery()?.matches ? "dark" : "light"
}

export interface ThemeControl {
  mode: "system" | "light" | "dark"
  setMode: (mode: "system" | "light" | "dark") => void
}

export interface AppContextValue {
  client: DaemonRpcClient
  stores: WorkbenchStores
  /** Browser Cordis layout-slot service (optional in tests). */
  ui: UiService | undefined
  /** Generic navigation state; drives `route`/`navigate` when provided. */
  nav: NavService | undefined
  /** Generic shell layout state; drives sidebar collapse when provided. */
  shellLayout: LayoutState | undefined
  /** True once initial store hydration finishes (defaults to true in tests). */
  hydrated: boolean
  t: Dictionary
  locale: Locale
  setLocale: (locale: Locale) => void
  preferences: DevicePreferences
  updatePreferences: (patch: Partial<DevicePreferences>) => void
  resetPreference: <K extends keyof DevicePreferences>(key: K) => void
  availableColorThemes: readonly ResolvedPluginTheme[]
  colorTheme: string
  setColorTheme: (selection: string) => void
  refreshColorThemes: () => Promise<void>
  activeTerminalTheme: ResolvedPluginTheme["terminal"]
  theme: ThemeControl
  sidebarWidth: number
  setSidebarWidth: (next: number) => void
  streamWidth: StreamWidth
  setStreamWidth: (next: StreamWidth) => void
  route: MainRoute | null
  navigate: (route: MainRoute) => void
  sidebarMode: SidebarMode
  sidebarCollapsed: boolean
  inspector: InspectorState
  setInspector: (inspector: InspectorState) => void
  openDiff: (params: {
    worktreePath: string
    title?: string
    threadId?: string
    workspaceId?: string
    channelId?: string
  }) => void
  openFiles: (params: {
    workspaceId: string
    threadId?: string
    channelId?: string
    worktreePath?: string
    filePath: string
    line?: number
  }) => void
  lastInspectorKind: string | null
  commandMenuOpen: boolean
  setCommandMenuOpen: (open: boolean) => void
  toast: ToastController
}

const AppContext = createContext<AppContextValue | null>(null)

export interface AppProviderProps {
  client: DaemonRpcClient
  stores: WorkbenchStores
  ui?: UiService
  nav?: NavService
  shellLayout?: LayoutState
  hydratedStore?: Store<boolean>
  toast?: ToastController
  initialLocale?: Locale
  children: ReactNode
}

export function AppProvider({
  client,
  stores,
  ui,
  nav,
  shellLayout,
  hydratedStore,
  toast,
  initialLocale,
  children,
}: AppProviderProps) {
  const fallbackHydrated = useMemo(() => createStore(true), [])
  const hydrated = useStore(hydratedStore ?? fallbackHydrated)
  const [preferences, setPreferences] = useState(readPreferences)
  const updatePreferences = useCallback((patch: Partial<DevicePreferences>) => {
    setPreferences((prev) => ({ ...prev, ...patch }))
  }, [])
  const resetPreference = useCallback(
    <K extends keyof DevicePreferences>(key: K) => {
      updatePreferences({ [key]: DEFAULT_PREFERENCES[key] })
    },
    [updatePreferences],
  )

  useEffect(() => writePreferences(preferences), [preferences])
  useEffect(() => {
    if (typeof document === "undefined") return
    const root = document.documentElement
    if (preferences.density === "default") root.removeAttribute("data-density")
    else root.dataset.density = preferences.density
    root.style.setProperty("--font-mono-size", `${preferences.monoFontSize}px`)
  }, [preferences.density, preferences.monoFontSize])

  useEffect(() => {
    if (!hydrated || !preferences.notificationsEnabled) return
    const sound = preferences.notificationSound
    // Seed from hydrated history before listening for live changes.
    const seenGates = new Set(stores.gate.getSnapshot().map((gate) => gate.id))
    const unsubscribeGate = stores.gate.subscribe(() => {
      for (const gate of stores.gate.getSnapshot()) {
        if (gate.status !== "pending" || seenGates.has(gate.id)) continue
        seenGates.add(gate.id)
        if (preferences.notifyNeedsYou)
          dispatchDesktopNotification("Needs you", gate.title, {
            sound,
            kind: "warn",
          })
      }
    })
    const running = new Set<string>()
    const finished = new Set<string>()
    function trackTurns() {
      for (const turn of stores.turn.getSnapshot()) {
        if (finished.has(turn.id)) continue
        if (turn.status === "running") {
          running.add(turn.id)
          continue
        }
        const wasRunning = running.delete(turn.id)
        if (turn.status !== "completed" && turn.status !== "failed") continue
        finished.add(turn.id)
        if (!wasRunning) continue
        const agent = stores.agent
          .getSnapshot()
          .find((agent) => agent.id === turn.agentProfileId)
        const body = agent?.name ?? turn.agentProfileId
        if (turn.status === "completed" && preferences.notifyTurnDone) {
          dispatchDesktopNotification("Turn completed", body, {
            sound,
            kind: "info",
          })
        } else if (turn.status === "failed" && preferences.notifySubagentFail) {
          dispatchDesktopNotification("Agent turn failed", body, {
            sound,
            kind: "fail",
          })
        }
      }
    }
    trackTurns()
    const unsubscribeTurn = stores.turn.subscribe(trackTurns)
    return () => {
      unsubscribeGate()
      unsubscribeTurn()
    }
  }, [hydrated, stores, preferences])

  const fallbackToast = useMemo(() => createToastController(), [])
  const resolvedToast = toast ?? fallbackToast
  useEffect(() => () => fallbackToast.clear(), [fallbackToast])
  const [locale, setLocaleState] = useState<Locale>(
    () => initialLocale ?? readStoredLocale() ?? "en",
  )
  const [themeMode, setThemeModeState] =
    useState<ThemeControl["mode"]>(readStoredThemeMode)
  const setThemeMode = useCallback((next: ThemeControl["mode"]) => {
    setThemeModeState(next)
    TypedStorage.set(THEME_STORAGE_KEY, next)
  }, [])
  const [availableColorThemes, setThemes] = useState<ResolvedPluginTheme[]>([])
  const revision = useStore(stores.themeRevision)
  const request = useRef(0)
  const refreshColorThemes = useCallback(async () => {
    const current = ++request.current
    try {
      const { themes } = await client.listThemes()
      if (current !== request.current || !Array.isArray(themes)) return
      setThemes(themes)
      setPreferences((prev) =>
        prev.colorTheme === "default" ||
        themes.some(
          (t) =>
            themeId(t) === prev.colorTheme || pairId(t) === prev.colorTheme,
        )
          ? prev
          : { ...prev, colorTheme: "default" },
      )
    } catch {
      // Keep the last successful palette during a transport interruption.
    }
  }, [client])
  useEffect(() => {
    void revision
    if (hydrated) void refreshColorThemes()
    return () => {
      request.current++
    }
  }, [revision, hydrated, refreshColorThemes])
  const colorTheme = preferences.colorTheme
  const setColorTheme = useCallback(
    (selection: string) => {
      const pinned = fixedAppearance(selection, availableColorThemes)
      if (pinned) setThemeMode(pinned)
      updatePreferences({ colorTheme: selection })
    },
    [availableColorThemes, setThemeMode, updatePreferences],
  )
  const resolved = useStore(stores.themeStore)
  const appearance = themeMode === "system" ? resolved : themeMode
  const [activeTerminalTheme, setTerminalTheme] =
    useState<ResolvedPluginTheme["terminal"]>()
  useLayoutEffect(() => {
    const fixed = fixedAppearance(colorTheme, availableColorThemes)
    if (fixed && fixed !== appearance)
      updatePreferences({ colorTheme: "default" })
    stores.colorThemeStore.set(() => colorTheme)
    setTerminalTheme(
      applyColorTheme(colorTheme, appearance, availableColorThemes)
        .terminalTheme,
    )
  }, [colorTheme, appearance, availableColorThemes, stores, updatePreferences])
  useLayoutEffect(
    () => () => {
      document.getElementById("heph-plugin-theme")?.remove()
    },
    [],
  )
  useLayoutEffect(() => {
    ui?.updatePresentation(preferences, activeTerminalTheme)
  }, [ui, preferences, activeTerminalTheme])
  const [sidebarWidth, updateSidebarWidth] = useState(readSidebarWidth)
  const setSidebarWidth = useCallback((next: number) => {
    const width = clampSidebarWidth(next)
    updateSidebarWidth(width)
    TypedStorage.set(SIDEBAR_WIDTH_STORAGE_KEY, String(width))
  }, [])
  const [streamWidth, setStreamWidthState] = useState<StreamWidth>(() =>
    readStoredStreamWidth(),
  )
  const setStreamWidth = useCallback((next: StreamWidth) => {
    const normalized: StreamWidth =
      next === "full" ? "full" : clampStreamWidth(next)
    setStreamWidthState(normalized)
    persistStreamWidth(normalized)
  }, [])
  const [inspector, setInspectorState] = useState<InspectorState>(null)
  const [lastInspectorKind, setLastInspectorKind] = useState<string | null>(
    null,
  )
  const [commandMenuOpen, setCommandMenuOpen] = useState(false)
  // Route lives in the shared NavService when one is supplied (plugin
  //-driven navigation); otherwise a local store keeps standalone renders
  // (tests, embedded views) working unchanged.
  const fallbackRoute = useMemo(() => createStore<MainRoute | null>(null), [])
  const routeStore = nav?.route ?? fallbackRoute
  const route = useStore(routeStore)

  const sidebarMode: SidebarMode = isSettingsRoute(route) ? "settings" : "main"
  const expanded = useMemo(() => createStore(false), [])
  const sidebarCollapsed = useStore(
    sidebarMode === "settings"
      ? expanded
      : (shellLayout?.sidebarCollapsed ?? expanded),
  )

  const setLocale = useCallback(
    (next: Locale) => {
      stores.localeStore.set(() => next)
      setLocaleState(next)
      TypedStorage.set(LOCALE_STORAGE_KEY, next)
      if (typeof document !== "undefined") {
        document.documentElement.lang = next
      }
    },
    [stores],
  )

  useEffect(() => {
    stores.localeStore.set(() => locale)
    if (typeof document !== "undefined") {
      document.documentElement.lang = locale
    }
  }, [locale, stores])

  // Theme: `data-theme` attribute pinned per mode; "system" removes the
  // attribute so the tokens.css media-query preference applies.
  useLayoutEffect(() => {
    if (typeof document === "undefined") {
      return
    }
    const root = document.documentElement
    if (themeMode === "system") {
      root.removeAttribute("data-theme")
      const media = systemThemeQuery()
      const sync = () =>
        stores.themeStore.set(() => (media?.matches ? "dark" : "light"))
      sync()
      media?.addEventListener("change", sync)
      return () => media?.removeEventListener("change", sync)
    }
    root.setAttribute("data-theme", themeMode)
    stores.themeStore.set(() => themeMode)
  }, [themeMode, stores])

  const openDiff = useCallback(
    (params: Parameters<AppContextValue["openDiff"]>[0]) => {
      ui?.inspector.openResource(
        params.workspaceId
          ? encodeWorkspaceFileUri({
              workspaceId: params.workspaceId,
              threadId: params.threadId || undefined,
              path: params.worktreePath,
            }).replace("heph://file/", "heph://diff/")
          : `heph://diff/${encodeURIComponent(params.worktreePath)}`,
        params,
      )
    },
    [ui],
  )

  const openFiles = useCallback(
    ({ filePath, ...params }: Parameters<AppContextValue["openFiles"]>[0]) => {
      ui?.inspector.openResource(
        encodeWorkspaceFileUri({
          path: filePath,
          workspaceId: params.workspaceId,
          threadId: params.threadId,
          line: params.line,
        }),
        {
          path: filePath,
          ...params,
        },
      )
    },
    [ui],
  )

  // Plugin actions and rail clicks can also replace a built-in inspector.
  useLayoutEffect(() => {
    if (!ui) return
    const syncSelection = () => {
      const selection = ui.inspector.getState()
      if (!selection) return
      setInspectorState(null)
      const tab = ui
        .get("inspectorTab")
        .find((tab) => tab.id === selection.tabId)
      setLastInspectorKind(tab?.kind || selection.tabId)
    }
    syncSelection()
    return ui.inspector.subscribe(syncSelection)
  }, [ui])

  const setInspector = useCallback(
    (next: InspectorState) => {
      ui?.inspector.close()
      if (next) setLastInspectorKind(next.kind)
      setInspectorState(next)
    },
    [ui],
  )

  const navigate = useCallback(
    (next: MainRoute) => {
      nav?.closeMainView()
      routeStore.set(() => next)
    },
    [nav, routeStore],
  )

  const value = useMemo<AppContextValue>(
    () => ({
      client,
      stores,
      ui,
      nav,
      shellLayout,
      hydrated,
      t: dictionaryFor(locale),
      locale,
      setLocale,
      theme: { mode: themeMode, setMode: setThemeMode },
      availableColorThemes,
      colorTheme,
      setColorTheme,
      refreshColorThemes,
      activeTerminalTheme,
      preferences,
      updatePreferences,
      resetPreference,
      sidebarWidth,
      setSidebarWidth,
      streamWidth,
      setStreamWidth,
      route,
      navigate,
      sidebarMode,
      sidebarCollapsed,
      inspector,
      setInspector,
      openDiff,
      openFiles,
      lastInspectorKind,
      commandMenuOpen,
      setCommandMenuOpen,
      toast: resolvedToast,
    }),
    [
      client,
      stores,
      ui,
      nav,
      shellLayout,
      hydrated,
      locale,
      setLocale,
      themeMode,
      setThemeMode,
      availableColorThemes,
      colorTheme,
      setColorTheme,
      refreshColorThemes,
      activeTerminalTheme,
      preferences,
      updatePreferences,
      resetPreference,
      sidebarWidth,
      setSidebarWidth,
      streamWidth,
      setStreamWidth,
      route,
      navigate,
      sidebarMode,
      sidebarCollapsed,
      inspector,
      setInspector,
      openDiff,
      openFiles,
      lastInspectorKind,
      commandMenuOpen,
      resolvedToast,
    ],
  )

  return (
    <AppContext.Provider value={value}>
      <ConfirmProvider>{children}</ConfirmProvider>
    </AppContext.Provider>
  )
}

export function useApp(): AppContextValue {
  const value = useContext(AppContext)
  if (!value) {
    throw new Error("useApp must be used inside <AppProvider>")
  }
  return value
}

/** Optional variant for primitives that can render standalone in tests. */
export function useOptionalApp(): AppContextValue | null {
  return useContext(AppContext)
}

const noSubscribe = () => () => {}
export function useWorkbenchSnapshot() {
  const reader = useApp().ui?.workbench
  return useSyncExternalStore(reader?.subscribe ?? noSubscribe, () =>
    reader?.getSnapshot(),
  )
}

export function usePluginInspector() {
  const controller = useApp().ui?.inspector
  return useSyncExternalStore(
    controller?.subscribe ?? noSubscribe,
    () => controller?.getState() ?? null,
  )
}

/** Also invalidates resources on a same-URL credential switch. */
export function useEndpointGeneration() {
  const { stores, client } = useApp()
  return useSyncExternalStore(
    stores.daemon.subscribe,
    () => client.endpointGeneration,
  )
}
