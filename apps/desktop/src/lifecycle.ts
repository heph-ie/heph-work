import { randomUUID } from "node:crypto"
import { readFileSync, writeFileSync } from "node:fs"
import { type DaemonLauncher, SHUTDOWN_TIMEOUT_MS } from "./daemon-launcher.js"

type Preventable = { preventDefault(): void }

// Electron does not await before-quit listeners. Cancel every request until
// the single stop attempt settles, then let the second app.quit() through.
export class QuitController {
  #phase: "running" | "stopping" | "ready" = "running"

  constructor(
    private readonly launcher: Pick<DaemonLauncher, "stopDaemon">,
    private readonly app: { quit(): void },
  ) {}

  get quitting() {
    return this.#phase !== "running"
  }

  async beforeQuit(event: Preventable) {
    if (this.#phase === "ready") return
    event.preventDefault()
    if (this.quitting) return
    this.#phase = "stopping"
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        this.launcher.stopDaemon(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("Daemon stop timed out")),
            SHUTDOWN_TIMEOUT_MS,
          )
        }),
      ])
    } catch (error) {
      console.warn("Unable to confirm daemon shutdown", error)
    } finally {
      clearTimeout(timer)
      this.#phase = "ready"
      this.app.quit()
    }
  }
}

type Behavior = "ask" | "quit" | "minimize"
type Choice = Exclude<Behavior, "ask"> | "cancel"

function isBehavior(value: unknown): value is Behavior {
  return value === "ask" || value === "quit" || value === "minimize"
}

export class ClosePreference {
  constructor(private readonly file: string) {}

  get(): Behavior {
    try {
      const value = JSON.parse(readFileSync(this.file, "utf8"))
      if (isBehavior(value)) return value
    } catch {
      // First launch, missing or unreadable preferences.
    }
    return "ask"
  }

  set(value: unknown) {
    if (!isBehavior(value)) throw new TypeError("Invalid close behavior")
    writeFileSync(this.file, JSON.stringify(value), { mode: 0o600 })
  }
}

export class CloseController {
  #pending?: { id: string; timer?: ReturnType<typeof setTimeout> }
  #native = false

  constructor(
    private readonly preference: ClosePreference,
    private readonly actions: {
      quitting(): boolean
      send(id: string | null): boolean
      askNative(): Promise<{ choice: Choice; remember: boolean }>
      minimize(): void
      quit(): void
    },
  ) {}

  close(event: Preventable) {
    if (this.actions.quitting()) return
    event.preventDefault()
    if (this.#native) return
    if (this.#pending) {
      // An acknowledged dialog can disappear if the workbench unmounts.
      // A second close after acknowledgement must still offer a way out.
      if (!this.#pending.timer) void this.fallback()
      return
    }
    const behavior = this.preference.get()
    if (behavior !== "ask") return this.#apply(behavior, false)
    const id = randomUUID()
    this.#pending = { id, timer: setTimeout(() => void this.fallback(), 1200) }
    if (!this.actions.send(id)) void this.fallback()
  }

  acknowledge(id: unknown) {
    if (this.#pending && this.#pending.id === id) {
      clearTimeout(this.#pending.timer)
      this.#pending.timer = undefined
    }
  }

  resolve(id: unknown, choice: unknown, remember: unknown) {
    if (!this.#pending || id !== this.#pending.id) return
    if (
      (choice !== "cancel" && choice !== "minimize" && choice !== "quit") ||
      typeof remember !== "boolean"
    )
      throw new TypeError("Invalid close decision")
    this.dispose()
    this.#apply(choice, remember)
  }

  dispose() {
    clearTimeout(this.#pending?.timer)
    this.#pending = undefined
  }

  async fallback() {
    if (!this.#pending || this.actions.quitting()) return
    this.dispose()
    this.#native = true
    try {
      this.actions.send(null)
      const { choice, remember } = await this.actions.askNative()
      this.#apply(choice, remember)
    } catch (error) {
      console.warn("Unable to show close dialog", error)
    } finally {
      this.#native = false
    }
  }

  #apply(choice: Choice, remember: boolean) {
    if (choice === "cancel" || this.actions.quitting()) return
    if (remember) {
      try {
        this.preference.set(choice)
      } catch (error) {
        console.warn("Unable to remember close behavior", error)
      }
    }
    this.actions[choice]()
  }
}
