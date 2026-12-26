import type { Logger } from "@heph/kernel"

export interface DaemonLogEntry {
  seq: number
  timestamp: string
  level: "info" | "warn" | "error"
  message: string
  data?: Record<string, unknown>
}

export class LogRing {
  private seq = 0
  private entries: DaemonLogEntry[] = []
  constructor(readonly capacity = 500) {}
  push(
    level: DaemonLogEntry["level"],
    message: string,
    data?: Record<string, unknown>,
  ) {
    this.entries.push({
      seq: ++this.seq,
      timestamp: new Date().toISOString(),
      level,
      message,
      data,
    })
    if (this.entries.length > this.capacity) this.entries.shift()
  }
  list({
    level = "all",
    limit = this.capacity,
  }: {
    level?: "all" | "warn" | "error"
    limit?: number
  } = {}) {
    if (limit <= 0) return []
    return this.entries
      .filter((entry) => level === "all" || entry.level === level)
      .slice(-limit)
  }
  clear() {
    this.entries = []
  }
  wrapLogger(base: Logger, level?: DaemonLogEntry["level"]): Logger {
    return (message, error) => {
      // The kernel logger has no severity field. Keep raw error payloads private.
      this.push(
        level ?? (error === undefined ? "warn" : "error"),
        String(message),
      )
      base(message, error)
    }
  }
}
