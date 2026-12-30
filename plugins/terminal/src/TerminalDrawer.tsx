import type {
  HephClientContext,
  ReadonlyWorkbenchSnapshot,
} from "@heph/plugin-sdk/client"
import { Button } from "@heph/ui"
import type { FitAddon } from "@xterm/addon-fit"
import type { Terminal } from "@xterm/xterm"
import { useEffect, useRef, useState } from "react"
import type { ClientFrame } from "./frames.js"

type Phase = "connecting" | "connected" | "reconnecting" | "exited" | "failed"

function closePty(rpc: HephClientContext["rpc"], ptyId: string) {
  if (!rpc.signal?.aborted)
    void rpc.call("pty.close", { ptyId }).catch(() => {})
}

const status = {
  en: {
    restart: "New shell",
    connecting: "Connecting…",
    reconnecting: "Reconnecting…",
    exited: "Shell exited",
    failed: "Connection failed",
    reconnect: "Reconnect",
  },
  "zh-CN": {
    restart: "新建终端",
    connecting: "正在连接…",
    reconnecting: "正在重新连接…",
    exited: "终端已退出",
    failed: "连接失败",
    reconnect: "重新连接",
  },
}

export function TerminalDrawer({
  ctx,
  snapshot,
  active,
  visible,
  threadId,
  workspaceId,
  cwd,
}: {
  ctx: HephClientContext
  snapshot: ReadonlyWorkbenchSnapshot
  active: boolean
  workspaceId?: string
  visible: boolean
  threadId: string
  cwd: string
}) {
  const { rpc, ws: sockets } = ctx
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
  const [phase, setPhase] = useState<Phase>("connecting")
  const [attempt, retry] = useState(0)
  const shellRef = useRef<{
    ptyId: string
    cwd: string
    threadId: string
  } | null>(null)
  const t = status[snapshot.locale]
  // A socket attempt owns the xterm renderer. Only tab teardown owns the shell.
  useEffect(() => {
    return () => {
      const ptyId = shellRef.current?.ptyId
      shellRef.current = null
      if (ptyId) closePty(rpc, ptyId)
    }
  }, [rpc])
  const activeVisibleRef = useRef(active && visible)
  activeVisibleRef.current = active && visible
  const paletteRef = useRef(palette)
  useEffect(() => {
    paletteRef.current = palette
    if (terminalRef.current) terminalRef.current.options.theme = palette
  }, [palette])

  useEffect(() => {
    let cancelled = false
    let socket: WebSocket | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    async function mount() {
      setPhase(attempt && shellRef.current ? "reconnecting" : "connecting")
      const container = containerRef.current
      if (!container) return
      const [{ Terminal: XTerm }, { FitAddon: XTermFitAddon }] =
        await Promise.all([import("@xterm/xterm"), import("@xterm/addon-fit")])
      if (cancelled || rpc.signal?.aborted) return
      const shell = shellRef.current
      if (shell && (shell.threadId !== threadId || shell.cwd !== cwd)) {
        shellRef.current = null
        closePty(rpc, shell.ptyId)
      }
      let ptyId = shellRef.current?.ptyId
      if (!ptyId) {
        const { terminalShell } = preferencesRef.current
        const handle = await rpc.call<{ ptyId: string }>("pty.open", {
          threadId,
          workspaceId,
          ...(terminalShell ? { shell: terminalShell } : {}),
          cwd,
          cols: Math.max(20, Math.floor(container.clientWidth / 8)),
          rows: Math.max(8, Math.floor(container.clientHeight / 16)),
        })
        if (cancelled || rpc.signal?.aborted) {
          closePty(rpc, handle.ptyId)
          return
        }
        ptyId = handle.ptyId
        shellRef.current = { ptyId, threadId, cwd }
      }
      const terminal = new XTerm({
        disableStdin: true,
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
      const ws = sockets.open("/api/pty", { ptyId })
      socket = ws
      const send = (frame: ClientFrame) => {
        if (cancelled || ws.readyState !== WebSocket.OPEN) return
        try {
          ws.send(JSON.stringify(frame))
        } catch {
          ws.close()
        }
      }
      const resize = () =>
        send({
          type: "resize",
          cols: terminal.cols,
          rows: terminal.rows,
        })
      ws.onmessage = (event) => {
        if (!cancelled) terminal.write(String(event.data))
      }
      // A browser socket error is followed by close with the final code.
      ws.onclose = ({ code }) => {
        if (cancelled) return
        terminal.options.disableStdin = true
        if (code === 4404) {
          shellRef.current = null
          setPhase("exited")
          return
        }
        setPhase("reconnecting")
        timer = setTimeout(() => {
          if (!cancelled && !rpc.signal?.aborted) retry((n) => n + 1)
        }, 1000)
      }
      ws.onopen = () => {
        if (cancelled) return
        terminal.options.disableStdin = false
        setPhase("connected")
        resize()
        if (activeVisibleRef.current) terminal.focus()
      }
      terminal.onData((data) => send({ type: "stdin", data }))
      terminal.onResize(() => {
        if (!terminal.options.disableStdin) resize()
      })
    }
    void mount().catch(() => {
      if (!cancelled) setPhase("failed")
    })
    return () => {
      cancelled = true
      clearTimeout(timer)
      socket?.close()
      terminalRef.current?.dispose()
      terminalRef.current = null
      fitAddonRef.current = null
    }
  }, [rpc, sockets, cwd, threadId, workspaceId, attempt])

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
      data-phase={phase}
      style={{ backgroundColor: palette.background }}
    >
      {phase !== "connected" && (
        <div className="ht-status" role="status">
          {t[phase]}
          {phase !== "connecting" && (
            <Button size="sm" onClick={() => retry((n) => n + 1)}>
              {phase === "exited" ? t.restart : t.reconnect}
            </Button>
          )}
        </div>
      )}
      <div
        className="ht-screen"
        data-terminal-theme={appearance}
        ref={containerRef}
      />
    </div>
  )
}
