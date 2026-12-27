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
const updateInput = getInput.extend({
  ns: namespace,
  revision: z.number().int(),
  user: values,
})
const setInput = getInput.extend({ values })
type Values = z.infer<typeof values>
type Listener = (next: Values) => void
export class DshSettings extends Service {
  private readonly defaults = new Map<
    string,
    { owner: string; base: Values; schema: unknown }
  >()
  private readonly revisions = new Map<string, number>()
  private readonly listeners = new Map<string, Set<Listener>>()
  private readonly dir: string
  constructor(ctx: Context, home: string) {
    super(ctx, "settings")
    this.dir = join(home, "plugin-settings")
    ctx.rpc.register({
      method: "dsh.settings.describe",
      inputSchema: getInput,
      handler: (params) => {
        const { pluginId } = getInput.parse(params)
        return [...this.defaults]
          .filter(([, entry]) => entry.owner === pluginId)
          .map(([ns]) => this.view(ns))
      },
    })
    ctx.rpc.register({
      method: "dsh.settings.update",
      inputSchema: updateInput,
      handler: (params) => {
        const { pluginId, ns, revision, user } = updateInput.parse(params)
        const entry = this.defaults.get(ns)
        if (entry?.owner !== pluginId || revision !== this.revisions.get(ns))
          return false
        if (typeof entry.schema === "function") {
          try {
            entry.schema({ ...entry.base, ...user })
          } catch {
            return false
          }
        }
        this.save(ns, user)
        return this.view(ns)
      },
    })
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
  configure(ns: string, base: Values = {}, schema?: unknown) {
    const defaults = {
      owner: "dshPluginId" in this.ctx ? (this.ctx.dshPluginId ?? ns) : ns,
      base: values.parse(base),
      schema,
    }
    this.revisions.set(ns, (this.revisions.get(ns) ?? 0) + 1)
    this.defaults.set(ns, defaults)
    this.ctx.effect(() => () => {
      if (this.defaults.get(ns) === defaults) this.defaults.delete(ns)
    })
    return this.get(ns)
  }
  register(ns: string, schema: unknown, { base }: { base: Values }) {
    this.configure(ns, base, schema)
    return {
      get: () => this.get(ns),
      watch: (listener: Listener) => this.subscribe(ns, listener),
    }
  }
  private view(ns: string) {
    const entry = this.defaults.get(ns)
    const base = entry?.base ?? {}
    const user = this.read(ns)
    // Peer schema fields are callable. Send their public metadata only.
    const schema =
      entry?.schema === undefined
        ? undefined
        : JSON.parse(
            JSON.stringify(entry.schema, (_, v) =>
              typeof v === "function" && v.type ? { ...v } : v,
            ),
          )
    return {
      ns,
      schema,
      base,
      user,
      value: { ...base, ...user },
      revision: this.revisions.get(ns),
    }
  }
  get(ns: string) {
    return { ...structuredClone(this.defaults.get(ns)?.base), ...this.read(ns) }
  }
  private read(ns: string) {
    try {
      return values.parse(JSON.parse(readFileSync(this.file(ns), "utf8")))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return {}
      throw error
    }
  }
  set(ns: string, patch: Values) {
    return this.save(ns, { ...this.read(ns), ...values.parse(patch) })
  }
  private save(ns: string, user: Values) {
    const next = { ...structuredClone(this.defaults.get(ns)?.base), ...user }
    const file = this.file(ns)
    mkdirSync(this.dir, { recursive: true, mode: 0o700 })
    const tmp = `${file}.${randomUUID()}`
    try {
      writeFileSync(tmp, JSON.stringify(user), { flag: "wx", mode: 0o600 })
      renameSync(tmp, file)
    } finally {
      rmSync(tmp, { force: true })
    }
    this.revisions.set(ns, (this.revisions.get(ns) ?? 0) + 1)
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
    dshPluginId?: string
    settings: DshSettings
  }
}
