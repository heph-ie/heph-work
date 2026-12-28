import { mkdir, mkdtemp, readdir, rm, stat } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { expect, it, vi } from "vitest"
import { listDirectories } from "./fs-browse.js"

vi.mock("node:fs/promises", { spy: true })

it.each(["stat", "readdir"])(
  "reports EACCES on %s separately from an empty listing",
  async (operation) => {
    const error = Object.assign(new Error("permission denied"), {
      code: "EACCES",
    })
    if (operation === "stat") vi.mocked(stat).mockRejectedValueOnce(error)
    else vi.mocked(readdir).mockRejectedValueOnce(error)
    expect(await listDirectories(os.tmpdir())).toMatchObject({
      reason: "EACCES",
      dirs: [],
    })
  },
)

it("reports truncation only when a directory has been omitted", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "browse-"))
  try {
    await Promise.all(
      Array.from({ length: 100 }, (_, i) => mkdir(path.join(root, String(i)))),
    )
    expect((await listDirectories(root)).truncated).toBeFalsy()
    await mkdir(path.join(root, "more"))
    const result = await listDirectories(root)
    expect(result.dirs).toHaveLength(100)
    expect(result.truncated).toBe(true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
