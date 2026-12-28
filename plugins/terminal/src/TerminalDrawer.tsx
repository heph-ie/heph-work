import type {
  HephClientContext,
  ReadonlyWorkbenchSnapshot,
} from "@heph/plugin-sdk/client"
import type { FitAddon } from "@xterm/addon-fit"
import type { IDisposable, Terminal } from "@xterm/xterm"
import { useEffect, useRef } from "react"

export function TerminalDrawer({
  ctx,
  snapshot,
  active,
  visible,
  threadId,
  cwd,
}: {
  ctx: HephClientContext
  snapshot: ReadonlyWorkbenchSnapshot
  active: boolean
  visible: boolean
  threadId: string
  cwd: string
}) {
  const { preferences, activeTerminalTheme: palette, appearance } = snapshot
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
      const handle = await ctx.rpc.call<{ ptyId: string }>("pty.open", {
        threadId,
        ...(terminalShell ? { shell: terminalShell } : {}),
        cwd,
        cols,
        rows,
      })
      if (cancelled) {
        void ctx.rpc.call("pty.close", { ptyId: handle.ptyId }).catch(() => {})
        return
      }
      try {
        const terminal = new XTerm({
          fontSize: preferencesRef.current.monoFontSize,
          fontFamily: "JetBrains Mono, monospace",
          theme: paletteRef.current,
        })
        terminalRef.current = terminal
        const fit = new XTermFitAddon()
        terminal.loadAddon(fit)
        terminal.open(container)
        fitAddonRef.current = fit
        fit.fit()
        if (activeVisibleRef.current) {
          terminal.focus()
        }
        const socket = ctx.ws.open("/api/pty", { ptyId: handle.ptyId })
        cleanupRef.current = () => socket.close()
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
          void ctx.rpc
            .call("pty.close", { ptyId: handle.ptyId })
            .catch(() => {})
        }
      } catch {
        cleanupRef.current?.()
        cleanupRef.current = null
        terminalRef.current?.dispose()
        terminalRef.current = null
        fitAddonRef.current = null
        void ctx.rpc.call("pty.close", { ptyId: handle.ptyId }).catch(() => {})
      }
    }
    void mount().catch(() => {})
    return () => {
      cancelled = true
      cleanupRef.current?.()
      cleanupRef.current = null
    }
  }, [ctx, cwd, threadId])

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

  return (
    <div
      className="ht-pane"
      hidden={!active}
      aria-hidden={!active || undefined}
      data-testid="terminal-drawer"
      style={{ backgroundColor: palette.background }}
    >
      <div
        className="ht-screen"
        data-terminal-theme={appearance}
        ref={containerRef}
      />
    </div>
  )
}
