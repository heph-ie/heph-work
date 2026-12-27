import { randomUUID } from "node:crypto"
import {
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { join } from "node:path"
import { type Context, Service } from "cordis"
import { z } from "zod"

const namespace = z.string().min(1)
const values = z.record(z.string(), z.json())
const getInput = z.object({ pluginId: namespace })
const setInput = getInput.extend({ values })
type Values = z.infer<typeof values>
type Listener = (next: Values) => void
export class DshSettings extends Service {
  private readonly defaults = new Map<string, Values>()
  private readonly listeners = new Map<string, Set<Listener>>()
  private readonly dir: string
  constructor(ctx: Context, home: string) {
    super(ctx, "settings")
    this.dir = join(home, "plugin-settings")
    ctx.rpc.register({
      method: "dsh.settings.get",
      inputSchema: getInput,
      handler: (params) =>
        this.get((params as z.infer<typeof getInput>).pluginId),
    })
    ctx.rpc.register({
      method: "dsh.settings.set",
      inputSchema: setInput,
      handler: (params) => {
        const { pluginId, values } = params as z.infer<typeof setInput>
        return this.set(pluginId, values)
      },
    })
  }
  private file(ns: string) {
    if (this.ctx.store.db.isTransaction)
      throw new Error("Settings I/O forbidden inside a SQLite transaction")
    return join(this.dir, `${encodeURIComponent(namespace.parse(ns))}.json`)
  }
  configure(ns: string, base: Values = {}) {
    const defaults = values.parse(base)
    this.defaults.set(ns, defaults)
    this.ctx.effect(() => () => {
      if (this.defaults.get(ns) === defaults) this.defaults.delete(ns)
    })
    return this.get(ns)
  }
  register(ns: string, _schema: unknown, { base }: { base: Values }) {
    this.configure(ns, base)
    return {
      get: () => this.get(ns),
      watch: (listener: Listener) => this.subscribe(ns, listener),
    }
  }
  get(ns: string) {
    const base = structuredClone(this.defaults.get(ns) ?? {})
    try {
      return {
        ...base,
        ...values.parse(JSON.parse(readFileSync(this.file(ns), "utf8"))),
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return base
      throw error
    }
  }
  set(ns: string, patch: Values) {
    const next = { ...this.get(ns), ...values.parse(patch) }
    const file = this.file(ns)
    mkdirSync(this.dir, { recursive: true, mode: 0o700 })
    const tmp = `${file}.${randomUUID()}`
    try {
      writeFileSync(tmp, JSON.stringify(next), { flag: "wx", mode: 0o600 })
      renameSync(tmp, file)
    } finally {
      rmSync(tmp, { force: true })
    }
    const report = (error: unknown) =>
      this.ctx.logger(`Settings listener failed for ${ns}`, error)
    for (const listener of this.listeners.get(ns) ?? []) {
      try {
        Promise.resolve(listener(structuredClone(next))).catch(report)
      } catch (error) {
        report(error)
      }
    }
    return next
  }
  subscribe(ns: string, listener: Listener) {
    const listeners = this.listeners.get(ns) ?? new Set<Listener>()
    listeners.add(listener)
    this.listeners.set(ns, listeners)
    return this.ctx.effect(() => () => {
      listeners.delete(listener)
      if (!listeners.size) this.listeners.delete(ns)
    })
  }
}
declare module "cordis" {
  interface Context {
    settings: DshSettings
  }
}
