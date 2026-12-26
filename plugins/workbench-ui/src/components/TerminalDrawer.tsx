import type { FitAddon } from "@xterm/addon-fit"
import type { IDisposable, ITheme, Terminal } from "@xterm/xterm"
import { useEffect, useRef, useState } from "react"
import { useApp } from "../app-context.js"
import { Button } from "../primitives/Button.js"
import { SegmentedControl } from "../primitives/SegmentedControl.js"

const LIGHT_TERMINAL_THEME: ITheme = {
  background: "#f8f8f9",
  foreground: "#1c1c1e",
  cursor: "#686789",
  cursorAccent: "#f8f8f9",
  selectionBackground: "rgba(104, 103, 137, 0.22)",
  black: "#1c1c1e",
  red: "#b5525c",
  green: "#4b6b47",
  yellow: "#967032",
  blue: "#4e6485",
  magenta: "#686789",
  cyan: "#3e7072",
  white: "#d4d4d8",
  brightBlack: "#71717a",
  brightRed: "#c75d68",
  brightGreen: "#5a7d55",
  brightYellow: "#ab8038",
  brightBlue: "#5e7699",
  brightMagenta: "#7d7ca3",
  brightCyan: "#4d8486",
  brightWhite: "#ffffff",
}

const DARK_TERMINAL_THEME: ITheme = {
  background: "#141416",
  foreground: "#e4e4e7",
  cursor: "#a8c4c5",
  cursorAccent: "#141416",
  selectionBackground: "rgba(168, 196, 197, 0.25)",
  black: "#18181b",
  red: "#e69a9f",
  green: "#a5bc9b",
  yellow: "#e5d5a3",
  blue: "#9fabb9",
  magenta: "#b8b6d6",
  cyan: "#9bc2c3",
  white: "#e4e4e7",
  brightBlack: "#71717a",
  brightRed: "#f0b2b7",
  brightGreen: "#b9ccb0",
  brightYellow: "#eee2ba",
  brightBlue: "#b7c2ce",
  brightMagenta: "#cdcce6",
  brightCyan: "#b2d3d4",
  brightWhite: "#ffffff",
}

function resolveDarkAppearance(): boolean {
  if (typeof document === "undefined") {
    return false
  }
  const attr = document.documentElement.getAttribute("data-theme")
  if (attr === "dark") {
    return true
  }
  if (attr === "light") {
    return false
  }
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-color-scheme: dark)").matches
  )
}

/**
 * On-demand right Inspector or embedded bottom-drawer tab hosting the
 * auxiliary Shell PTY (daemon-owned, survives UI reconnects).
 */
export function TerminalDrawer({
  threadId,
  cwd,
  title,
  workspaceId,
  channelId,
  worktreePath,
  embedded = false,
  active = true,
  visible = true,
  onClose,
}: {
  threadId: string
  cwd: string
  title: string
  workspaceId?: string
  channelId?: string
  worktreePath?: string
  embedded?: boolean
  active?: boolean
  visible?: boolean
  onClose: () => void
}) {
  const { client, preferences, t, theme, setInspector } = useApp()
  const containerRef = useRef<HTMLDivElement>(null)
  const terminalRef = useRef<Terminal | null>(null)
  const fitAddonRef = useRef<FitAddon | null>(null)
  const preferencesRef = useRef(preferences)
  useEffect(() => {
    preferencesRef.current = preferences
  }, [preferences])
  useEffect(() => {
    const term = terminalRef.current
    if (!term) return
    term.options.fontSize = preferences.monoFontSize
    fitAddonRef.current?.fit()
  }, [preferences.monoFontSize])
  const cleanupRef = useRef<(() => void) | null>(null)
  const activeVisibleRef = useRef(active && visible)
  activeVisibleRef.current = active && visible
  const [isDark, setIsDark] = useState<boolean>(() => resolveDarkAppearance())
  const isDarkRef = useRef(isDark)
  isDarkRef.current = isDark

  // Keep terminal theme synced with Light / Dark / System mode changes.
  useEffect(() => {
    void theme.mode
    const sync = () => {
      const dark = resolveDarkAppearance()
      setIsDark(dark)
      if (terminalRef.current) {
        terminalRef.current.options.theme = dark
          ? DARK_TERMINAL_THEME
          : LIGHT_TERMINAL_THEME
      }
    }
    sync()
    const observer =
      typeof MutationObserver !== "undefined"
        ? new MutationObserver(sync)
        : null
    observer?.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    })
    const mql =
      typeof window !== "undefined" && typeof window.matchMedia === "function"
        ? window.matchMedia("(prefers-color-scheme: dark)")
        : null
    mql?.addEventListener?.("change", sync)
    return () => {
      observer?.disconnect()
      mql?.removeEventListener?.("change", sync)
    }
  }, [theme.mode])

  useEffect(() => {
    let cancelled = false
    async function mount() {
      const container = containerRef.current
      if (!container) {
        return
      }
      const [{ Terminal: XTerm }, { FitAddon: XTermFitAddon }] =
        await Promise.all([import("@xterm/xterm"), import("@xterm/addon-fit")])
      if (cancelled) {
        return
      }
      const cols = Math.max(20, Math.floor(container.clientWidth / 8))
      const rows = Math.max(8, Math.floor(container.clientHeight / 16))
      const { terminalShell } = preferencesRef.current
      const handle = await client.call<{ ptyId: string }>("pty.open", {
        threadId,
        ...(terminalShell ? { shell: terminalShell } : {}),
        cwd,
        cols,
        rows,
      })
      if (cancelled) {
        void client.call("pty.close", { ptyId: handle.ptyId }).catch(() => {})
        return
      }
      try {
        const terminal = new XTerm({
          fontSize: preferencesRef.current.monoFontSize,
          fontFamily: "JetBrains Mono, monospace",
          theme: isDarkRef.current ? DARK_TERMINAL_THEME : LIGHT_TERMINAL_THEME,
        })
        const fit = new XTermFitAddon()
        terminal.loadAddon(fit)
        terminal.open(container)
        terminalRef.current = terminal
        fitAddonRef.current = fit
        fit.fit()
        if (activeVisibleRef.current) {
          terminal.focus()
        }
        const socket = client.openPtySocket(handle.ptyId)
        socket.onerror = () => {}
        socket.onmessage = (event) => {
          terminal.write(String(event.data))
        }
        const dataDisposable: IDisposable = terminal.onData((data) => {
          if (socket.readyState === WebSocket.OPEN) {
            socket.send(data)
          }
        })
        const sendResize = () => {
          if (socket.readyState === WebSocket.OPEN) {
            socket.send(
              JSON.stringify({
                type: "resize",
                cols: terminal.cols,
                rows: terminal.rows,
              }),
            )
          }
        }
        const resizeDisposable: IDisposable = terminal.onResize(sendResize)
        socket.onopen = sendResize
        cleanupRef.current = () => {
          dataDisposable.dispose()
          resizeDisposable.dispose()
          socket.close()
          terminal.dispose()
          if (terminalRef.current === terminal) {
            terminalRef.current = null
          }
          if (fitAddonRef.current === fit) {
            fitAddonRef.current = null
          }
          void client.call("pty.close", { ptyId: handle.ptyId }).catch(() => {})
        }
      } catch {
        void client.call("pty.close", { ptyId: handle.ptyId }).catch(() => {})
      }
    }
    void mount().catch(() => {})
    return () => {
      cancelled = true
      cleanupRef.current?.()
      cleanupRef.current = null
    }
  }, [client, cwd, threadId])

  useEffect(() => {
    if (!(active && visible)) {
      return
    }
    const rafId = requestAnimationFrame(() => {
      try {
        fitAddonRef.current?.fit()
      } catch {
        // Ignore transient measurements while drawer animates open.
      }
      terminalRef.current?.focus()
    })

    const container = containerRef.current
    if (!container || typeof ResizeObserver === "undefined") {
      return () => {
        cancelAnimationFrame(rafId)
      }
    }

    let resizeRafId: number | null = null
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0]
      if (
        !entry ||
        entry.contentRect.width <= 0 ||
        entry.contentRect.height <= 0
      ) {
        return
      }
      if (resizeRafId !== null) {
        cancelAnimationFrame(resizeRafId)
      }
      resizeRafId = requestAnimationFrame(() => {
        resizeRafId = null
        try {
          fitAddonRef.current?.fit()
        } catch {
          // Ignore transient measurements during resize.
        }
      })
    })
    observer.observe(container)

    return () => {
      cancelAnimationFrame(rafId)
      if (resizeRafId !== null) {
        cancelAnimationFrame(resizeRafId)
      }
      observer.disconnect()
    }
  }, [active, visible])

  const content = (
    <>
      {!embedded ? (
        <div className="truncate border-b border-hairline px-3.5 py-2 font-mono text-[11px] text-ink-muted">
          {cwd}
        </div>
      ) : null}
      <div
        className="min-h-0 flex-1 overflow-hidden px-2 py-1.5"
        data-terminal-theme={isDark ? "dark" : "light"}
        ref={containerRef}
        style={{
          backgroundColor: isDark
            ? DARK_TERMINAL_THEME.background
            : LIGHT_TERMINAL_THEME.background,
        }}
      />
    </>
  )

  if (embedded) {
    return (
      <div
        aria-hidden={!active || undefined}
        className={
          active ? "flex min-h-0 flex-1 flex-col bg-surface" : "hidden"
        }
        data-testid="terminal-drawer"
      >
        {content}
      </div>
    )
  }

  return (
    <aside
      className="flex h-full w-[380px] shrink-0 flex-col overflow-hidden rounded-[var(--r-sheet)] bg-surface shadow-sheet"
      data-testid="terminal-drawer"
    >
      <div className="flex h-[46px] shrink-0 items-center justify-between border-b border-hairline px-3">
        <SegmentedControl
          ariaLabel="Inspector"
          onChange={(next) => {
            if (next === "diff") {
              setInspector({
                kind: "diff",
                worktreePath: worktreePath ?? cwd,
                title,
                threadId,
                workspaceId,
                channelId,
              })
            }
          }}
          options={[
            { value: "diff", label: t.diff },
            { value: "terminal", label: t.terminal },
          ]}
          value="terminal"
        />
        <Button
          aria-label={t.close}
          data-testid="inspector-close"
          onClick={onClose}
          size="icon-sm"
          variant="ghost"
        >
          ✕
        </Button>
      </div>
      {content}
    </aside>
  )
}
