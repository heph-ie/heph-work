import { expect, expectTypeOf, it, vi } from "vitest"
import { z } from "zod"
import { type RpcMethodSpec, registerTypedRpc } from "./host.js"

it("registers validation for dispatch and passes the transformed output through once", async () => {
  const register = vi.fn<(spec: RpcMethodSpec) => void>()
  const transform = vi.fn((value: string) => value.length)
  const schema = z.object({ name: z.string().transform(transform) })
  registerTypedRpc(
    { rpc: { register } },
    "sample.size",
    schema,
    async ({ name }) => {
      expectTypeOf(name).toEqualTypeOf<number>()
      return name + 1
    },
  )
  expect(register).toHaveBeenCalledTimes(1)
  const spec = register.mock.calls[0]?.[0]
  if (!spec) throw new Error("RPC registration missing")
  expect(spec.method).toBe("sample.size")
  expect(spec.inputSchema).toBe(schema)
  expect(spec.inputSchema?.safeParse({ name: 1 }).success).toBe(false)
  const data = spec.inputSchema?.parse({ name: "abc" })
  expect(await spec.handler(data)).toBe(4)
  expect(transform).toHaveBeenCalledTimes(1)
})
