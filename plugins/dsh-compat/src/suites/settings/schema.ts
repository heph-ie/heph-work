import { Schema } from "../../host/peers/schemastery.js"
import { unsupported } from "../unsupported.js"

type Draft = Record<string, unknown>
type Path = readonly string[]
type Node = ReturnType<typeof Schema.string> & {
  dict?: Record<string, Node>
  inner?: Node
}

function record(value: unknown): value is Draft {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

// Accept both the upstream uid/refs wire format and peer schema trees.
function rehydrate(serialized: unknown): Node {
  const refs =
    record(serialized) && record(serialized.refs) ? serialized.refs : undefined
  const visiting = new Set<unknown>()
  function read(key: unknown): Node {
    const node =
      refs &&
      (typeof key === "number" || typeof key === "string") &&
      Object.hasOwn(refs, key)
        ? refs[key]
        : key
    if (!record(node) || visiting.has(node))
      return unsupported("settingsSchema.rehydrate")
    visiting.add(node)
    const field = build(node)
    visiting.delete(node)
    if (record(node.meta)) Object.assign(field.meta, node.meta)
    return field
  }
  function build(node: Draft): Node {
    switch (node.type) {
      case "string":
      case "number":
      case "boolean":
      case "any":
        return Schema[node.type]()
      case "array":
      case "dict":
        return Schema[node.type](read(node.inner))
      case "object":
        if (record(node.dict))
          return Schema.object(
            Object.fromEntries(
              Object.entries(node.dict).map(([k, v]) => [k, read(v)]),
            ),
          )
        break
      case "const":
        if (
          typeof node.value === "string" ||
          typeof node.value === "number" ||
          typeof node.value === "boolean"
        )
          return Schema.const(node.value)
        break
      case "union":
        if (Array.isArray(node.list)) return Schema.union(node.list.map(read))
    }
    return unsupported("settingsSchema.rehydrate")
  }
  return read(refs && record(serialized) ? serialized.uid : serialized)
}

function getPath(value: unknown, path: Path): unknown {
  for (const key of path) {
    if (!value || typeof value !== "object" || !Object.hasOwn(value, key))
      return undefined
    value = Reflect.get(value, key)
  }
  return value
}
function hasPath(value: unknown, path: Path) {
  if (!path.length) return value !== undefined
  const parent = getPath(value, path.slice(0, -1))
  return (
    parent !== null &&
    typeof parent === "object" &&
    Object.hasOwn(parent, path[path.length - 1])
  )
}

function edit(root: Draft, path: Path, remove: boolean, value?: unknown) {
  if (!path.length) throw new Error("Settings edits need a non-empty path")
  if (
    path.some((key) => ["__proto__", "prototype", "constructor"].includes(key))
  )
    throw new TypeError("Unsafe settings path")
  if (remove && !hasPath(root, path)) return root
  const next = { ...root }
  let target: Draft | unknown[] = next
  for (const [index, key] of path.entries()) {
    const child = getPath(target, [key])
    if (
      Array.isArray(target) &&
      (!/^(0|[1-9]\d*)$/.test(key) || Number(key) > target.length)
    )
      throw new TypeError("Invalid array index")
    if (index === path.length - 1) {
      if (!remove) Reflect.set(target, key, value)
      else if (Array.isArray(target)) target.splice(Number(key), 1)
      else Reflect.deleteProperty(target, key)
      break
    }
    const copy: Draft | unknown[] = Array.isArray(child)
      ? [...child]
      : record(child)
        ? { ...child }
        : /^\d+$/.test(path[index + 1])
          ? []
          : {}
    Reflect.set(target, key, copy)
    target = copy
  }
  return next
}

export const settingsSchema = {
  rehydrate,
  validate(node: Node, draft: unknown) {
    try {
      node(draft)
    } catch (error) {
      return error instanceof Error ? error.message : String(error)
    }
  },
  nodeAtPath(node: Node | undefined, path: Path) {
    for (const key of path) {
      if (node?.type === "object")
        node =
          node.dict && Object.hasOwn(node.dict, key)
            ? node.dict[key]
            : undefined
      else if (node?.type === "array" || node?.type === "dict")
        node = node.inner
      else return undefined
    }
    return node
  },
  getPath,
  hasPath,
  setPath: (root: Draft, path: Path, value: unknown) =>
    edit(root, path, false, value),
  deletePath: (root: Draft, path: Path) => edit(root, path, true),
}
