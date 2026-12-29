import { randomUUID } from "node:crypto"
import { EOL } from "node:os"
import { stripVTControlCharacters } from "node:util"
import ptyModule from "@lydell/node-pty"

export interface PtyHandle {
  ptyId: string
  threadId?: string
  workspaceId?: string
  cwd: string
  pid: number
}

const SCROLLBACK_BYTES = 64 * 1024

interface PtyEntry {
  handle: PtyHandle
  term: PtyProcess
  /** Ring buffer of recent output, capped at 64KB. */
  ring: Buffer[]
  ringBytes: number
  listeners: Set<(chunk: string, exited?: boolean) => void>
  expiry?: NodeJS.Timeout
  exitCode?: number
  ringTrimmed?: boolean
  exited: boolean
}

/** Minimal structural type so tests can stub the PTY backend. */
export interface PtyProcess {
  write(data: string): void
  resize(cols: number, rows: number): void
  kill(): void
  readonly pid: number
  onData(listener: (data: string) => void): void
  onExit(listener: (code: number | { exitCode: number }) => void): void
}

/**
 * Daemon-owned auxiliary Shell PTYs. Instances live in the daemon
 * across UI reconnects; each carries a 64KB scrollback ring buffer so a
 * reattaching client replays everything it missed.
 */
export class PtyHost {
  private readonly entries = new Map<string, PtyEntry>()
  private readonly backend: (
    command: string,
    args: string[],
    cwd: string,
    cols: number,
    rows: number,
    env: NodeJS.ProcessEnv,
  ) => PtyProcess

  constructor(backend?: PtyHost["backend"]) {
    this.backend =
      backend ??
      ((command, args, cwd, cols, rows, env) => {
        // @lydell/node-pty is the maintained drop-in fork of node-pty
        // (upstream 1.1.0 fails to spawn on current macOS); tests may
        // inject a stub backend via the constructor.
        return ptyModule.spawn(command, args, {
          cwd,
          cols,
          rows,
          env: env as Record<string, string>,
        }) as unknown as PtyProcess
      })
  }

  openShellPty(opts: {
    shell?: string
    threadId?: string
    workspaceId?: string
    cwd: string
    cols: number
    rows: number
  }): PtyHandle {
    const shell = opts.shell?.trim() || process.env.SHELL || "/bin/sh"
    if (shell.includes("\0")) throw new Error("Invalid shell: null byte")
    const env: NodeJS.ProcessEnv = { ...process.env, TERM: "xterm-256color" }
    const term = this.backend(
      shell,
      ["-l"],
      opts.cwd,
      opts.cols,
      opts.rows,
      env,
    )
    const handle: PtyHandle = {
      ptyId: `pty_${randomUUID().slice(0, 8)}`,
      threadId: opts.threadId,
      workspaceId: opts.workspaceId,
      cwd: opts.cwd,
      pid: term.pid,
    }
    const entry: PtyEntry = {
      handle,
      term,
      ring: [],
      ringBytes: 0,
      listeners: new Set(),
      exited: false,
    }
    this.entries.set(handle.ptyId, entry)
    term.onData((data) => {
      if (entry.exited) return
      this.appendScrollback(entry, Buffer.from(data, "utf8"))
      for (const listener of entry.listeners) {
        listener(data)
      }
    })
    term.onExit((code) => {
      if (entry.exited) return
      entry.exitCode = typeof code === "number" ? code : code.exitCode
      // Allow a late attach to replay the final output for 30 seconds.
      entry.expiry = setTimeout(() => {
        if (this.entries.get(handle.ptyId) === entry)
          this.entries.delete(handle.ptyId)
      }, 30_000).unref()
      this.notifyExit(entry)
    })
    return handle
  }

  private notifyExit(entry: PtyEntry) {
    entry.exited = true
    for (const listener of entry.listeners) {
      listener(`[process exited]${EOL}`, true)
    }
    entry.listeners.clear()
  }

  private appendScrollback(entry: PtyEntry, chunk: Buffer): void {
    if (!chunk.length) return
    entry.ring.push(chunk)
    entry.ringBytes += chunk.length
    while (entry.ringBytes > SCROLLBACK_BYTES) {
      entry.ringTrimmed = true
      const oldest = entry.ring[0]
      let trim = Math.min(oldest.length, entry.ringBytes - SCROLLBACK_BYTES)
      // Skip continuation bytes if the byte budget cuts through a code point.
      while (trim < oldest.length && (oldest[trim] & 0xc0) === 0x80) trim++
      entry.ringBytes -= trim
      if (trim === oldest.length) entry.ring.shift()
      else {
        const tail = oldest.subarray(trim)
        // Do not retain an oversized backing allocation through a slice.
        entry.ring[0] =
          oldest.length > SCROLLBACK_BYTES ? Buffer.from(tail) : tail
      }
    }
  }

  replayScrollback(ptyId: string): string {
    const entry = this.entries.get(ptyId)
    if (!entry) throw new Error(`unknown pty "${ptyId}"`)
    return Buffer.concat(entry.ring).toString("utf8")
  }

  listRetained() {
    return [...this.entries.values()].map(({ handle, exited, exitCode }) => ({
      ...handle,
      exited,
      exitCode,
    }))
  }

  readScrollback(
    ptyId: string,
    opts: { maxLines?: number; stripAnsi?: boolean } = {},
  ) {
    const entry = this.entries.get(ptyId)
    if (!entry) throw new Error(`unknown pty "${ptyId}"`)
    const { cwd, threadId } = entry.handle
    const raw = this.replayScrollback(ptyId)
    const text = opts.stripAnsi === false ? raw : stripVTControlCharacters(raw)
    const maxLines = Math.min(400, Math.max(1, opts.maxLines ?? 120))
    // A final newline terminates the last line without adding an empty one.
    const lines = text.split(/(?<=\n)/)
    const bytes = Buffer.from(lines.slice(-maxLines).join(""))
    let start = Math.max(0, bytes.length - 16 * 1024)
    while (start < bytes.length && (bytes[start] & 0xc0) === 0x80) start++
    return {
      ptyId,
      cwd,
      threadId,
      exited: entry.exited,
      exitCode: entry.exitCode,
      output: bytes.toString("utf8", start),
      truncated: !!entry.ringTrimmed || lines.length > maxLines || start > 0,
    }
  }

  /** Replays the scrollback then streams live output. Returns detach. */
  attach(
    ptyId: string,
    onChunk: (chunk: string) => void,
    onExit?: () => void,
  ): () => void {
    const entry = this.entries.get(ptyId)
    if (!entry) throw new Error(`unknown pty "${ptyId}"`)
    const send = (chunk: string, exited = false) => {
      try {
        onChunk(chunk)
        if (exited) onExit?.()
      } catch {
        // One broken socket must not interrupt the shell or other listeners.
      }
    }
    const replayed = this.replayScrollback(ptyId)
    if (replayed.length > 0) send(replayed)
    if (entry.exited) {
      send(`[process exited]${EOL}`, true)
      return () => {}
    }
    entry.listeners.add(send)
    return () => {
      entry.listeners.delete(send)
    }
  }

  write(ptyId: string, data: string): void {
    const entry = this.entries.get(ptyId)
    if (!entry) throw new Error(`unknown pty "${ptyId}"`)
    if (entry.exited) throw new Error(`pty "${ptyId}" has exited`)
    entry.term.write(data)
  }

  resize(ptyId: string, cols: number, rows: number): void {
    const entry = this.entries.get(ptyId)
    if (!entry) throw new Error(`unknown pty "${ptyId}"`)
    // A resize racing a shell exit is a no-op, not a throw (NF-1):
    // resizing a dead process can blow up node-pty mid-teardown.
    if (entry.exited) return
    entry.term.resize(cols, rows)
  }

  close(ptyId: string): void {
    const entry = this.entries.get(ptyId)
    if (!entry) return
    this.entries.delete(ptyId)
    clearTimeout(entry.expiry)
    if (entry.exited) return
    this.notifyExit(entry)
    try {
      entry.term.kill()
    } catch {
      // Already dead.
    }
  }

  list(): PtyHandle[] {
    return [...this.entries.values()]
      .filter((entry) => !entry.exited)
      .map((entry) => entry.handle)
  }

  disposeAll(): void {
    for (const ptyId of [...this.entries.keys()]) {
      this.close(ptyId)
    }
  }
}
