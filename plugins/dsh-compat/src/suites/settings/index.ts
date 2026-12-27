import type { Scope } from "../../client/module-loader.js"
import type { createSlots } from "../../client/slots.js"
import type { SessionRpcClient } from "../sessions/index.js"
import { unsupported } from "../unsupported.js"
import { settingsSchema } from "./schema.js"

type Slots = ReturnType<ReturnType<typeof createSlots>>
type Data = Record<string, unknown>
interface Namespace {
  ns: string
  value: Data
  base: Data
  user: Data
  revision: number
  schema?: unknown
}
interface Snapshot {
  status: "idle" | "loading" | "ready"
  error: string | null
  view?: { writable: boolean; hasDocument: boolean; namespaces: Namespace[] }
}
type Op =
  | { op: "set"; path: readonly string[]; value: unknown }
  | { op: "unset"; path: readonly string[] }

export function createSettings({
  client,
  scope,
  slots,
  pluginId,
}: {
  client: SessionRpcClient
  scope: Scope
  slots?: Slots
  pluginId: string
}) {
  let snapshot: Snapshot = { status: "idle", error: null }
  const listeners = new Set<() => void>()
  const forms = new Map<string, ReturnType<typeof createForm>>()
  scope.track(() => {
    listeners.clear()
    forms.clear()
  })

  function publish(next: Snapshot) {
    if (scope.disposed) return
    snapshot = next
    for (const fn of listeners) fn()
  }
  function subscribe(fn: () => void) {
    listeners.add(fn)
    return scope.track(() => listeners.delete(fn))
  }
  function acceptView(row: Namespace) {
    const view = snapshot.view
    if (!view) return
    publish({
      ...snapshot,
      view: {
        ...view,
        namespaces: view.namespaces.map((old) =>
          old.ns === row.ns && old.revision <= row.revision ? row : old,
        ),
      },
    })
  }
  let pending: Promise<void> | undefined
  async function load() {
    if (scope.disposed) return
    if (!snapshot.view) publish({ status: "loading", error: null })
    try {
      const namespaces = (await client.call("dsh.settings.describe", {
        pluginId,
      })) as Namespace[]
      // A refresh can overlap writes from forms already holding a revision.
      const current = new Map(
        snapshot.view?.namespaces.map((row) => [row.ns, row]),
      )
      for (const [i, row] of namespaces.entries()) {
        const newer = current.get(row.ns)
        if (newer && newer.revision > row.revision) namespaces[i] = newer
      }
      publish({
        status: "ready",
        error: null,
        view: { writable: true, hasDocument: false, namespaces },
      })
    } catch (error) {
      publish({
        ...snapshot,
        status: snapshot.view ? "ready" : "idle",
        error: String(error),
      })
    }
  }
  function ensure({ refresh = false } = {}) {
    if (!pending && (!snapshot.view || refresh))
      pending = Promise.resolve()
        .then(load)
        .finally(() => {
          pending = undefined
        })
    return pending ?? Promise.resolve()
  }
  const mirror = { getSnapshot: () => snapshot, subscribe, ensure, acceptView }

  function createForm(ns: string) {
    let tail = Promise.resolve()
    let value: {
      status: "loading" | "ready" | "unavailable"
      writable: boolean
    } & Partial<Namespace> = { status: "loading", writable: false }
    function derive() {
      if (!snapshot.view) return
      const row = snapshot.view.namespaces.find((row) => row.ns === ns)
      value = row
        ? { ...row, status: "ready", writable: true }
        : { status: "unavailable", writable: false }
    }
    subscribe(derive)
    derive()
    void ensure()
    function mutate(ops: readonly Op[], expectedRevision?: number) {
      const edits = structuredClone(ops)
      const task = tail.then(async () => {
        if (scope.disposed) return false
        await ensure()
        if (scope.disposed || value.status !== "ready") return false
        let user = value.user ?? {}
        for (const edit of edits) {
          if (edit.op === "set")
            user = settingsSchema.setPath(user, edit.path, edit.value)
          else if (edit.op === "unset")
            user = settingsSchema.deletePath(user, edit.path)
          else return unsupported("settings.mutate")
        }
        const result = (await client.call("dsh.settings.update", {
          pluginId,
          ns,
          user,
          revision: expectedRevision ?? value.revision,
        })) as Namespace | false
        if (!result) {
          await ensure({ refresh: true })
          return false
        }
        acceptView(result)
        return true
      })
      tail = task.then(
        () => undefined,
        () => undefined,
      )
      return task
    }
    return {
      getSnapshot: () => value,
      subscribe,
      mutate,
      set: (field: string, value: unknown) =>
        mutate([{ op: "set", path: [field], value }]),
      unset: (field: string) => mutate([{ op: "unset", path: [field] }]),
    }
  }
  const settings = {
    get(ns: string) {
      let form = forms.get(ns)
      if (!form) {
        form = createForm(ns)
        forms.set(ns, form)
      }
      return form
    },
    describe: () => mirror,
    whileServed(
      namespaces: readonly string[],
      register: (served: ReadonlySet<string>) => () => void,
    ) {
      let off: (() => void) | undefined
      const sync = () => {
        const served = new Set(snapshot.view?.namespaces.map((row) => row.ns))
        if (namespaces.some((ns) => served.has(ns))) off ??= register(served)
        else {
          off?.()
          off = undefined
        }
      }
      const stop = subscribe(sync)
      void ensure()
      sync()
      return scope.track(() => {
        stop()
        off?.()
      })
    },
    sections() {
      if (!slots) return unsupported("settings.sections")
      const icons = new Map(
        slots
          .entriesOfSlot("settings.section.icon")
          .map((icon) => [icon.id, icon]),
      )
      return slots
        .entriesOfSlot("settings.section")
        .map(({ id, label, order, component }) => ({
          id,
          label,
          order,
          component,
          icon: icons.get(id)?.component,
        }))
    },
    renderSection({ id, close }: { id: string; close: () => void }) {
      if (!slots) return unsupported("settings.renderSection")
      return slots.renderSlot("settings.section", { close }, { only: id })
    },
    renderIcon(id: string, size: number, active: boolean) {
      if (!slots) return unsupported("settings.renderIcon")
      if (
        !slots
          .entriesOfSlot("settings.section")
          .some((section) => section.id === id)
      )
        return null
      return slots.renderSlot(
        "settings.section.icon",
        { size, active },
        { only: id },
      )
    },
    registerSection(
      options: Omit<Parameters<Slots["register"]>[0], "name"> & { id: string },
      component: Parameters<Slots["register"]>[1],
      icon?: Parameters<Slots["register"]>[1],
    ) {
      if (!slots) return unsupported("settings.registerSection")
      const remove = slots.register(
        { ...options, name: "settings.section" },
        component,
      )
      try {
        const removeIcon =
          icon &&
          slots.register({ ...options, name: "settings.section.icon" }, icon)
        return () => {
          removeIcon?.()
          remove?.()
        }
      } catch (error) {
        remove?.()
        throw error
      }
    },
    openDocument: () => unsupported("settings.openDocument"),
  }
  return { settings, settingsSchema }
}
