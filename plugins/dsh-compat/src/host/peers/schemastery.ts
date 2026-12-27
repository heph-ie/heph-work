import { z as validator } from "zod"

export interface Field {
  (input: unknown): unknown
  type: string
  meta: Record<string, unknown>
  extra(key: string, value: unknown): Field
  default(value: unknown): Field
  description(value: unknown): Field
  role(value: string): Field
  required(value?: boolean): Field
  hidden(value?: boolean): Field
  deprecated(value?: boolean): Field
  loose(value?: boolean): Field
}

// Keep schemas callable by Cordis while exposing DSH form metadata.
function schema(type: string, rule: validator.ZodType, fields = {}): Field {
  const meta: Record<string, unknown> = {}
  const parse = (input: unknown) => {
    if (input === undefined && meta.required)
      throw new TypeError("Missing required value")
    if (input === undefined) input = meta.default
    if (input === undefined && type !== "object") return undefined
    const result = rule.safeParse(input === undefined ? {} : input)
    if (result.success) return result.data
    if (!meta.loose) throw result.error
    return meta.default
  }
  const field: Field = Object.assign(parse, fields, {
    type,
    meta,
    extra(key: string, value: unknown) {
      meta[key] = value
      return field
    },
    default(value: unknown) {
      return this.extra("default", value)
    },
    description(value: unknown) {
      return this.extra("description", value)
    },
    role(value: string) {
      return this.extra("role", value)
    },
    required(value = true) {
      return this.extra("required", value)
    },
    hidden(value = true) {
      return this.extra("hidden", value)
    },
    deprecated(value = true) {
      return this.extra("deprecated", value)
    },
    loose(value = true) {
      return this.extra("loose", value)
    },
  })
  return field
}

function nested(field: Field | string | number | boolean) {
  if (typeof field !== "function") return validator.literal(field)
  return validator.transform((value, ctx) => {
    try {
      return field(value)
    } catch {
      ctx.addIssue({ code: "custom", message: `Invalid ${field.type}` })
      return validator.NEVER
    }
  })
}

export const Schema = {
  string: () => schema("string", validator.string()),
  number: () => schema("number", validator.number()),
  boolean: () => schema("boolean", validator.boolean()),
  any: () => schema("any", validator.any()),
  const: (value: string | number | boolean) =>
    schema("const", validator.literal(value), { value }),
  object(dict: Record<string, Field>) {
    const shape = Object.fromEntries(
      Object.entries(dict).map(([key, field]) => [key, nested(field)]),
    )
    return schema("object", validator.object(shape), { dict })
  },
  array: (inner: Field) =>
    schema("array", validator.array(nested(inner)), { inner }),
  dict: (inner: Field) =>
    schema("dict", validator.record(validator.string(), nested(inner)), {
      inner,
    }),
  union: (list: (Field | string | number | boolean)[]) =>
    schema("union", validator.union(list.map(nested)), { list }),
}

export { Schema as default, Schema as z }
