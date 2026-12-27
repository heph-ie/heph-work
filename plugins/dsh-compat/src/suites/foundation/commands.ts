import type { Scope } from "../../client/module-loader.js"
import type { ClientRuntimeConfig } from "../../client/types.js"
import { unsupported } from "../unsupported.js"

interface Descriptor {
  name: string
  label?: string
  description?: string
  aliases?: readonly string[]
}
interface Contribution {
  name: string
  label?(): string
  description?(): string
  available(session: { sessionId: string }): boolean
  ui: { kind: "action"; run(session: { sessionId: string }): unknown }
}
type State = "pending" | "ready" | "failed"
interface Entry {
  state: State
  commands?: readonly Descriptor[]
  pending: Promise<void>
  error?: unknown
}

export class CommandDirectory {
  #entries = new Map<string, Entry>()
  constructor(
    private fetchCommands: (
      sessionId: string,
    ) => Promise<readonly Descriptor[]>,
  ) {}
  status(id: string) {
    return this.#entries.get(id)?.state ?? "cold"
  }
  resolve(id: string, name: string) {
    return this.#entries
      .get(id)
      ?.commands?.find((c) => c.name === name || c.aliases?.includes(name))
  }
  refresh(id: string) {
    const previous = this.#entries.get(id)?.commands
    const entry: Entry = {
      state: previous ? "ready" : "pending",
      commands: previous,
      pending: Promise.resolve()
        .then(() => this.fetchCommands(id))
        .then((rows) => {
          entry.commands = rows
          entry.state = "ready"
        })
        .catch((error) => {
          entry.commands = undefined
          entry.error = error
          entry.state = "failed"
        }),
    }
    this.#entries.set(id, entry)
    return entry.pending
  }
  warm(id: string) {
    if (["cold", "failed"].includes(this.status(id))) void this.refresh(id)
  }
  resetSession(id: string) {
    this.#entries.delete(id)
    this.warm(id)
  }
  resetConnected() {
    for (const id of [...this.#entries.keys()]) this.resetSession(id)
  }
  invalidateAll() {
    for (const id of this.#entries.keys()) void this.refresh(id)
  }
  clear() {
    this.#entries.clear()
  }
  async ensureReady(id: string, signal?: AbortSignal) {
    signal?.throwIfAborted()
    this.warm(id)
    while (true) {
      const entry = this.#entries.get(id)
      if (!entry) unsupported("commandUi.directory: cleared")
      if (entry.commands) return entry.commands
      if (entry.state === "failed") throw entry.error
      await new Promise<void>((resolve, reject) => {
        const abort = () => reject(signal?.reason)
        signal?.addEventListener("abort", abort, { once: true })
        entry.pending.then(() => {
          signal?.removeEventListener("abort", abort)
          resolve()
        })
      })
    }
  }
}

export function createCommands(
  { client, stores }: Pick<ClientRuntimeConfig, "client" | "stores">,
  lifetime: Scope,
) {
  const contributions = new Map<string, Contribution>()
  const decorations = new Map<string, Contribution>()
  const directory = new CommandDirectory(async () => {
    if (lifetime.disposed) unsupported("commandUi.list")
    return (await client.call("commands.list")) as Descriptor[]
  })
  lifetime.track(() => directory.clear())
  if (stores.daemon) {
    let state = stores.daemon.getSnapshot().state
    lifetime.track(
      stores.daemon.subscribe(() => {
        const next = stores.daemon?.getSnapshot().state
        if (next === "online" && state !== next) directory.resetConnected()
        state = next ?? "idle"
      }),
    )
  }
  return (scope: Scope) => {
    function add(map: Map<string, Contribution>, item: Contribution) {
      if (scope.disposed || item.ui.kind !== "action")
        unsupported("commandUi.register: only actions")
      const { name } = item
      if (!name || /[\s/]/.test(name) || map.has(name))
        throw new Error(`Invalid or duplicate command: ${name}`)
      map.set(name, item)
      return scope.track(() => map.delete(name))
    }
    async function list(sessionId: string, signal?: AbortSignal) {
      if (scope.disposed) unsupported("commandUi.list")
      const host = await directory.ensureReady(sessionId, signal)
      if (scope.disposed) unsupported("commandUi.list")
      const rows = [...host]
      for (const item of contributions.values()) {
        if (directory.resolve(sessionId, item.name))
          throw new Error(`Host command collision: ${item.name}`)
        if (item.available({ sessionId }))
          rows.push({
            name: item.name,
            label: item.label?.() ?? item.name,
            description: item.description?.(),
          })
      }
      return rows
    }
    return {
      register: (item: Contribution) => add(contributions, item),
      decorate: (item: Contribution) => add(decorations, item),
      list,
      directory,
      async execute(sessionId: string, line: string) {
        const [, name, args = ""] =
          /^\/?([^\s/]+)(?:\s+([\s\S]*))?$/.exec(line.trim()) ?? []
        if (!name || !(await list(sessionId)).some((row) => row.name === name))
          unsupported("commandUi.execute: unavailable")
        const local = contributions.get(name)
        if (local && args) unsupported("commandUi.execute: action arguments")
        if (local) return local.ui.run({ sessionId })
        const decoration = decorations.get(name)
        if (!args && decoration?.available({ sessionId }))
          return decoration.ui.run({ sessionId })
        const channelId = stores.thread
          .getSnapshot()
          .find((row) => row.id === sessionId)?.channelId
        const workspaceId = stores.channel
          ?.getSnapshot()
          .find((row) => row.id === channelId)?.workspaceId
        return client.call("commands.execute", {
          name,
          args,
          threadId: sessionId,
          channelId,
          workspaceId,
        })
      },
      popupFor: () => unsupported("commandUi.popupFor"),
      dismiss: () => unsupported("commandUi.dismiss"),
    }
  }
}
