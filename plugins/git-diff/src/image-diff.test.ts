import { mkdtemp, rm, symlink, unlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { HARD_MAX_GIT_FILE_BYTES, runGit } from "@heph/node-kit/git"
import type { HttpRequest, HttpRouteResponse } from "@heph/plugin-sdk/host"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { getUnifiedDiffForTop } from "./diff.js"
import { ImageDiffStore, registerImageDiff } from "./image-diff.js"

const png = Buffer.from(
  "89504e470d0a1a0a0000000d4948445200000001000000010804000000b51c0c020000000b4944415478da6364f80f00010501012718e3660000000049454e44ae426082",
  "hex",
)
const gif = Buffer.from(
  "47494638396101000100800000000000ffffff2c000000000100010000020144003b",
  "hex",
)
let root: string
let repo: string
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "heph-images-"))
  repo = join(root, "repo")
  await runGit(root, ["init", repo])
})
afterEach(async () => {
  vi.restoreAllMocks()
  await rm(root, { recursive: true, force: true })
})

async function blob(data: Buffer) {
  await writeFile(join(repo, "a.png"), data)
  return (await runGit(repo, ["hash-object", "-w", "a.png"])).stdout.trim()
}

it("serves opaque, expiring before and after snapshots without reopening working files", async () => {
  let get!: (req: HttpRequest) => HttpRouteResponse | Promise<HttpRouteResponse>
  const images = registerImageDiff({
    http: {
      register(route) {
        if (route.kind === "ws") throw new Error("unexpected WS")
        expect(route).toMatchObject({ method: "GET", path: "/api/git-image" })
        get = route.handler
      },
    },
  })
  const before = await blob(png)
  const after = await blob(gif)
  const image = await images.capture(repo, "a.png", before, after)
  expect(image).toMatchObject({
    before: {
      oid: before,
      mimeType: "image/png",
      width: 1,
      height: 1,
      sizeBytes: png.length,
    },
    after: {
      oid: after,
      mimeType: "image/gif",
      width: 1,
      height: 1,
      sizeBytes: gif.length,
    },
  })
  expect(JSON.stringify(image)).not.toContain("body")
  expect(JSON.stringify(image)).not.toContain(repo)
  const outside = join(root, "outside.png")
  await writeFile(outside, "sensitive")
  await unlink(join(repo, "a.png"))
  await symlink(outside, join(repo, "a.png"))
  const request = (side: string, handle = image?.handle) =>
    get({
      url: `/api/git-image?handle=${handle}&side=${side}&path=../outside.png&oid=${before}`,
      headers: {},
      async *[Symbol.asyncIterator]() {},
    })
  const response = await request("after")
  expect(response.headers).toMatchObject({
    "content-type": "image/gif",
    "x-content-type-options": "nosniff",
    "cache-control": "private, no-store",
  })
  expect(response.body).toEqual(gif)
  expect((await request("before")).body).toEqual(png)
  expect((await request("after", after)).status).toBe(404)
  expect((await request("after", "../outside.png")).status).toBe(404)
  expect((await request("constructor")).status).toBe(400)
  vi.spyOn(Date, "now").mockReturnValue(image?.expiresAt ?? 0)
  expect((await request("before")).status).toBe(404)
})

it("rejects SVG, malformed magic, oversized data, invalid dimensions and non-object inputs", async () => {
  const images = new ImageDiffStore()
  const tooLarge = Buffer.alloc(HARD_MAX_GIT_FILE_BYTES + 1)
  png.copy(tooLarge)
  const tooWide = Buffer.from(png)
  tooWide.writeUInt32BE(100000000, 16)
  const badMagic = Buffer.from(png)
  badMagic[0] = 0
  for (const bytes of [
    Buffer.from("<svg/>"),
    badMagic,
    png.subarray(0, 10),
    tooWide,
    tooLarge,
  ]) {
    expect(
      await images.capture(repo, "a.png", await blob(bytes)),
    ).toBeUndefined()
  }
  expect(
    await images.capture(repo, "a.png", "HEAD:a.png", "../outside.png"),
  ).toBeUndefined()
  expect(await images.capture(repo, "a.svg", await blob(png))).toBeUndefined()
})

it.each([
  ["jpg", "image/jpeg", "ffd8ffc0000b080001000101011100ffd9"],
  [
    "webp",
    "image/webp",
    "524946461600000057454250565038580a00000000000000000000000000",
  ],
])(
  "inspects %s and returns 404 for absent before side",
  async (ext, mimeType, hex) => {
    const images = new ImageDiffStore()
    const oid = await blob(Buffer.from(hex, "hex"))
    const image = await images.capture(repo, `new.${ext}`, undefined, oid)
    expect(image?.after).toMatchObject({ width: 1, height: 1, mimeType })
    expect(
      (await images.serve(`/?handle=${image?.handle}&side=before`)).status,
    ).toBe(404)
  },
)

it("pins scratch working images without resolving symlinks or ignored files", async () => {
  const store = new ImageDiffStore()
  const outside = join(root, "outside.png")
  await writeFile(outside, gif)
  await symlink(outside, join(repo, "link.png"))
  await writeFile(join(repo, "real"), png)
  await writeFile(join(repo, "ignored.gif"), gif)
  await writeFile(join(repo, ".gitignore"), "ignored.gif\n")
  const { images } = await getUnifiedDiffForTop(
    repo,
    "HEAD",
    { kind: "untracked" },
    store,
  )
  expect(images).toHaveLength(1)
  expect(images[0]).toMatchObject({
    path: "real",
    after: { mimeType: "image/png" },
  })
  await unlink(join(repo, "real"))
  const response = await store.serve(`/?handle=${images[0].handle}&side=after`)
  expect(response.body).toEqual(png)
})
