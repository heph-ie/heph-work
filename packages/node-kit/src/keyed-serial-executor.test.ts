import { expect, it } from "vitest"
import { KeyedSerialExecutor } from "./keyed-serial-executor.js"

it("runs independent keys and only evicts the last operation on a key", async () => {
  const queue = new KeyedSerialExecutor<string>()
  const first = Promise.withResolvers<void>()
  const second = Promise.withResolvers<void>()
  const order: number[] = []
  const one = queue.run("a", () => first.promise)
  const two = queue.run("a", () => {
    order.push(2)
    return second.promise
  })
  expect(await queue.run("b", () => 42)).toBe(42)
  expect(order).toEqual([])
  first.resolve()
  await one
  expect(queue.size).toBe(1)
  const three = queue.run("a", () => order.push(3))
  await Promise.resolve()
  expect(order).toEqual([2])
  second.resolve()
  await Promise.all([two, three])
  expect(order).toEqual([2, 3])
  expect(queue.size).toBe(0)
})

it("isolates rejection and drains work added during the wait", async () => {
  const queue = new KeyedSerialExecutor<number>()
  const failure = queue.run(1, () => {
    throw new Error("first")
  })
  const done = queue.drain()
  const hold = Promise.withResolvers<void>()
  const next = queue.run(1, () => hold.promise)
  await expect(failure).rejects.toThrow("first")
  expect(await Promise.race([done, Promise.resolve("busy")])).toBe("busy")
  hold.resolve()
  await done
  expect(queue.size).toBe(0)
  await next
})
