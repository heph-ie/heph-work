import type { ResolvedPluginTheme } from "@heph/plugin-sdk/schema"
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
import type {
  BottomTerminalState,
  InspectorState,
  MainRoute,
  TerminalTabSession,
} from "./routes.js"
import type { DaemonRpcClient } from "./rpc-client.js"
import { createStore, type Store, type WorkbenchStores } from "./stores.js"

export type {
  BottomTerminalState,
  InspectorState,
  MainRoute,
  TerminalTabSession,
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
  try {
    const raw = window.localStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY)
    if (raw?.trim()) return clampSidebarWidth(Number(raw))
  } catch {
    // Storage may be unavailable.
  }
  return SIDEBAR_WIDTH_DEFAULT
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
  try {
    const raw = window.localStorage.getItem(STREAM_WIDTH_STORAGE_KEY)
    if (raw === "full") {
      return "full"
    }
    if (raw !== null) {
      const parsed = Number.parseFloat(raw)
      if (Number.isFinite(parsed)) {
        return clampStreamWidth(parsed)
      }
    }
  } catch {
    // Ignore storage restrictions.
  }
  return STREAM_WIDTH_DEFAULT
}

function persistStreamWidth(next: StreamWidth): void {
  try {
    window.localStorage.setItem(
      STREAM_WIDTH_STORAGE_KEY,
      next === "full" ? "full" : String(clampStreamWidth(next)),
    )
  } catch {
    // Ignore storage restrictions.
  }
}

export const THEME_STORAGE_KEY = "heph.theme"

function readStoredThemeMode(): ThemeControl["mode"] {
  try {
    const raw = window.localStorage.getItem(THEME_STORAGE_KEY)
    if (raw === "system" || raw === "light" || raw === "dark") {
      return raw
    }
  } catch {
    // Storage may be unavailable.
  }
  return "system"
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
  lastInspectorKind: "diff" | "activity" | "team"
  bottomTerminal: BottomTerminalState
  openBottomTerminal: (opts: {
    threadId: string
    cwd: string
    title: string
    workspaceId?: string
    channelId?: string
  }) => void
  toggleBottomTerminal: (opts?: {
    threadId: string
    cwd: string
    title: string
    workspaceId?: string
    channelId?: string
  }) => void
  addBottomTerminalTab: (opts: {
    threadId: string
    cwd: string
    title: string
  }) => void
  selectBottomTerminalTab: (tabId: string) => void
  closeBottomTerminalTab: (tabId: string) => void
  hideBottomTerminal: () => void
  setBottomTerminal: (
    next: {
      threadId: string
      cwd: string
      title: string
      workspaceId?: string
      channelId?: string
    } | null,
  ) => void
  commandMenuOpen: boolean
  setCommandMenuOpen: (open: boolean) => void
  daemonSwitcherOpen: boolean
  setDaemonSwitcherOpen: (open: boolean) => void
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
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, next)
    } catch {
      // Keep in-memory theme when storage is unavailable.
    }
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
  const [sidebarWidth, updateSidebarWidth] = useState(readSidebarWidth)
  const setSidebarWidth = useCallback((next: number) => {
    const width = clampSidebarWidth(next)
    updateSidebarWidth(width)
    try {
      window.localStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, String(width))
    } catch {
      // Keep the in-memory value when persistence is disabled.
    }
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
  const [bottomTerminal, setBottomTerminalState] =
    useState<BottomTerminalState>({
      open: false,
      tabs: [],
      activeTabId: null,
    })
  const terminalTabSeqRef = useRef(0)
  const lastInspectorKindRef = useRef<"diff" | "activity" | "team">("diff")
  const [lastInspectorKind, setLastInspectorKind] = useState<
    "diff" | "activity" | "team"
  >("diff")
  const [commandMenuOpen, setCommandMenuOpen] = useState(false)
  const [daemonSwitcherOpen, setDaemonSwitcherOpen] = useState(false)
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
      try {
        window.localStorage.setItem(LOCALE_STORAGE_KEY, next)
      } catch {
        // Keep in-memory locale when storage is unavailable.
      }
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

  const openBottomTerminal = useCallback(
    (opts: {
      threadId: string
      cwd: string
      title: string
      workspaceId?: string
      channelId?: string
    }) => {
      setBottomTerminalState((prev) => {
        const activeMatch = prev.tabs.find(
          (tab) =>
            tab.id === prev.activeTabId &&
            tab.threadId === opts.threadId &&
            tab.cwd === opts.cwd,
        )
        const existing =
          activeMatch ??
          prev.tabs.find(
            (tab) => tab.threadId === opts.threadId && tab.cwd === opts.cwd,
          )
        if (existing) {
          return {
            ...prev,
            open: true,
            activeTabId: existing.id,
            workspaceId: opts.workspaceId ?? prev.workspaceId,
            channelId: opts.channelId ?? prev.channelId,
          }
        }
        const tab: TerminalTabSession = {
          id: `term_${++terminalTabSeqRef.current}`,
          threadId: opts.threadId,
          cwd: opts.cwd,
          title: opts.title,
        }
        return {
          open: true,
          tabs: [...prev.tabs, tab],
          activeTabId: tab.id,
          workspaceId: opts.workspaceId ?? prev.workspaceId,
          channelId: opts.channelId ?? prev.channelId,
        }
      })
    },
    [],
  )

  const hideBottomTerminal = useCallback(() => {
    setBottomTerminalState((prev) =>
      prev.open ? { ...prev, open: false } : prev,
    )
  }, [])

  const toggleBottomTerminal = useCallback(
    (opts?: {
      threadId: string
      cwd: string
      title: string
      workspaceId?: string
      channelId?: string
    }) => {
      setBottomTerminalState((prev) => {
        if (prev.open) {
          return { ...prev, open: false }
        }
        if (prev.tabs.length > 0) {
          if (opts) {
            const activeMatch = prev.tabs.find(
              (tab) =>
                tab.id === prev.activeTabId &&
                tab.threadId === opts.threadId &&
                tab.cwd === opts.cwd,
            )
            const existing =
              activeMatch ??
              prev.tabs.find(
                (tab) => tab.threadId === opts.threadId && tab.cwd === opts.cwd,
              )
            if (existing) {
              return {
                ...prev,
                open: true,
                activeTabId: existing.id,
                workspaceId: opts.workspaceId ?? prev.workspaceId,
                channelId: opts.channelId ?? prev.channelId,
              }
            }
            const tab: TerminalTabSession = {
              id: `term_${++terminalTabSeqRef.current}`,
              threadId: opts.threadId,
              cwd: opts.cwd,
              title: opts.title,
            }
            return {
              open: true,
              tabs: [...prev.tabs, tab],
              activeTabId: tab.id,
              workspaceId: opts.workspaceId ?? prev.workspaceId,
              channelId: opts.channelId ?? prev.channelId,
            }
          }
          return {
            ...prev,
            open: true,
            activeTabId: prev.activeTabId ?? prev.tabs[0]?.id ?? null,
          }
        }
        if (!opts) {
          return prev
        }
        const tab: TerminalTabSession = {
          id: `term_${++terminalTabSeqRef.current}`,
          threadId: opts.threadId,
          cwd: opts.cwd,
          title: opts.title,
        }
        return {
          open: true,
          tabs: [tab],
          activeTabId: tab.id,
          workspaceId: opts.workspaceId,
          channelId: opts.channelId,
        }
      })
    },
    [],
  )

  const addBottomTerminalTab = useCallback(
    (opts: { threadId: string; cwd: string; title: string }) => {
      setBottomTerminalState((prev) => {
        const hasSameTitle =
          opts.title.length === 0 ||
          prev.tabs.some((tab) => tab.title === opts.title)
        let nextTitle = opts.title
        if (hasSameTitle) {
          let n = prev.tabs.length + 1
          while (prev.tabs.some((tab) => tab.title === `Shell ${n}`)) {
            n += 1
          }
          nextTitle = `Shell ${n}`
        }
        const tab: TerminalTabSession = {
          id: `term_${++terminalTabSeqRef.current}`,
          threadId: opts.threadId,
          cwd: opts.cwd,
          title: nextTitle,
        }
        return {
          ...prev,
          open: true,
          tabs: [...prev.tabs, tab],
          activeTabId: tab.id,
        }
      })
    },
    [],
  )

  const selectBottomTerminalTab = useCallback((tabId: string) => {
    setBottomTerminalState((prev) => {
      if (!prev.tabs.some((tab) => tab.id === tabId)) {
        return prev
      }
      return {
        ...prev,
        open: true,
        activeTabId: tabId,
      }
    })
  }, [])

  const closeBottomTerminalTab = useCallback((tabId: string) => {
    setBottomTerminalState((prev) => {
      const idx = prev.tabs.findIndex((tab) => tab.id === tabId)
      if (idx === -1) {
        return prev
      }
      const nextTabs = prev.tabs.filter((tab) => tab.id !== tabId)
      if (nextTabs.length === 0) {
        return {
          open: false,
          tabs: [],
          activeTabId: null,
        }
      }
      const nextActiveTabId =
        prev.activeTabId === tabId
          ? (nextTabs[Math.min(idx, nextTabs.length - 1)]?.id ?? null)
          : prev.activeTabId
      return {
        ...prev,
        tabs: nextTabs,
        activeTabId: nextActiveTabId,
      }
    })
  }, [])

  const setBottomTerminal = useCallback(
    (
      next: {
        threadId: string
        cwd: string
        title: string
        workspaceId?: string
        channelId?: string
      } | null,
    ) => {
      if (next === null) {
        hideBottomTerminal()
      } else {
        openBottomTerminal(next)
      }
    },
    [hideBottomTerminal, openBottomTerminal],
  )

  const setInspector = useCallback(
    (next: InspectorState) => {
      if (next?.kind === "terminal") {
        openBottomTerminal({
          threadId: next.threadId,
          cwd: next.cwd,
          title: next.title,
          workspaceId: next.workspaceId,
          channelId: next.channelId,
        })
        return
      }
      if (
        next &&
        (next.kind === "diff" ||
          next.kind === "activity" ||
          next.kind === "team")
      ) {
        lastInspectorKindRef.current = next.kind
        setLastInspectorKind(next.kind)
      }
      setInspectorState(next)
    },
    [openBottomTerminal],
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
      lastInspectorKind,
      bottomTerminal,
      openBottomTerminal,
      toggleBottomTerminal,
      addBottomTerminalTab,
      selectBottomTerminalTab,
      closeBottomTerminalTab,
      hideBottomTerminal,
      setBottomTerminal,
      commandMenuOpen,
      setCommandMenuOpen,
      daemonSwitcherOpen,
      setDaemonSwitcherOpen,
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
      lastInspectorKind,
      bottomTerminal,
      openBottomTerminal,
      toggleBottomTerminal,
      addBottomTerminalTab,
      selectBottomTerminalTab,
      closeBottomTerminalTab,
      hideBottomTerminal,
      setBottomTerminal,
      commandMenuOpen,
      daemonSwitcherOpen,
      resolvedToast,
    ],
  )

  return <AppContext.Provider value={value}>{children}</AppContext.Provider>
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
