import { mkdir, mkdtemp, rm, symlink, unlink } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it } from "vitest"
import { PathWriteLock } from "./write-lock.js"

it("orders overlapping lock sets, deduplicates aliases and releases on failure", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ordered-lock-"))
  const alias = join(dir, "alias")
  try {
    await symlink(dir, alias, "junction")
    const locks = new PathWriteLock()
    const a = join(dir, "a")
    const b = join(dir, "b")
    const calls: string[] = []
    const first = locks.withWriteLocks(
      [b, a, join(alias, "a")],
      "first",
      () => {
        calls.push("first")
        expect(locks.describe(a)).toBe("first")
        expect(locks.describe(b)).toBe("first")
        throw new Error("test mutation failed")
      },
    )
    const second = locks.withWriteLocks([a, b], "second", () => {
      calls.push("second")
      expect(locks.describe(a)).toBe("second")
      expect(locks.describe(b)).toBe("second")
    })
    await expect(first).rejects.toThrow("test mutation failed")
    await second
    expect(calls).toEqual(["first", "second"])
    expect(locks.isLocked(a)).toBe(false)
    expect(locks.isLocked(b)).toBe(false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

it("rejects a single lock when its alias changed while waiting", async () => {
  const dir = await mkdtemp(join(tmpdir(), "single-lock-"))
  const alias = join(dir, "alias")
  const a = join(dir, "a")
  const b = join(dir, "b")
  try {
    await mkdir(a)
    await mkdir(b)
    await symlink(a, alias, "junction")
    const locks = new PathWriteLock()
    const release = await locks.acquire(a, "first")
    let ran = false
    const queued = locks.withWriteLock(alias, "second", () => {
      ran = true
    })
    await unlink(alias)
    await symlink(b, alias, "junction")
    release()
    await expect(queued).rejects.toThrow("Write lock target changed")
    expect(ran).toBe(false)
    expect(locks.isLocked(a)).toBe(false)
    expect(locks.isLocked(b)).toBe(false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
