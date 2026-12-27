import { resolveTerminalTheme } from "@heph/ui/theme"
import type { FitAddon } from "@xterm/addon-fit"
import type { IDisposable, Terminal } from "@xterm/xterm"
import { useEffect, useMemo, useRef } from "react"
import { useApp } from "../app-context.js"
import { useStore } from "../hooks.js"
import { Button } from "../primitives/Button.js"
import { SegmentedControl } from "../primitives/SegmentedControl.js"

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
  const { client, preferences, t, stores, activeTerminalTheme, setInspector } =
    useApp()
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
  const appearance = useStore(stores.themeStore)
  const palette = useMemo(
    () => ({ ...resolveTerminalTheme(appearance), ...activeTerminalTheme }),
    [appearance, activeTerminalTheme],
  )
  const paletteRef = useRef(palette)
  useEffect(() => {
    paletteRef.current = palette
    if (terminalRef.current) terminalRef.current.options.theme = palette
  }, [palette])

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
          theme: paletteRef.current,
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
        data-terminal-theme={appearance}
        ref={containerRef}
        style={{
          backgroundColor: palette.background,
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
