import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import type { HephStore } from "@heph/store"
import { afterEach, describe, expect, it } from "vitest"
import { type DaemonHandle, startDaemon } from "./index.js"

const tmpDirs: string[] = []
const handles: DaemonHandle[] = []

function tmpDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  tmpDirs.push(dir)
  return dir
}

function writeProfilesDir(profile: string, patch: string): string {
  const dir = tmpDir("heph-profiles-")
  writeFileSync(path.join(dir, `${profile}.cordis.patch.yml`), patch, "utf8")
  return dir
}
function createGraph(
  store: HephStore,
  rootPath = "/tmp/demo",
): {
  workspaceId: string
  threadId: string
} {
  const workspace = store.workspaces.create({
    name: "demo",
    rootPath,
  })
  const agent = store.agents.create({
    workspaceId: workspace.id,
    name: "claude",
    providerId: "claude-code",
    permissionPolicy: "ask",
  })
  const channel = store.channels.create({
    workspaceId: workspace.id,
    kind: "channel",
    name: "core",
    leadAgentId: agent.id,
    memberAgentIds: [agent.id],
  })
  const thread = store.threads.create({
    channelId: channel.id,
    workspaceId: workspace.id,
  })
  return { workspaceId: workspace.id, threadId: thread.id }
}
async function startTestDaemon(
  overrides: Partial<Parameters<typeof startDaemon>[0]> = {},
): Promise<DaemonHandle> {
  const handle = await startDaemon({
    host: "127.0.0.1",
    port: 0,
    token: "secret-tok",
    dbPath: ":memory:",
    profile: "headless",
    homeDir: tmpDir("heph-home-"),
    profilesDir: writeProfilesDir("headless", "plugins: {}\n"),
    ...overrides,
  })
  handles.push(handle)
  return handle
}
afterEach(async () => {
  for (const handle of handles.splice(0)) {
    await handle.stop()
  }
  for (const dir of tmpDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

const headers = { authorization: "Bearer secret-tok" }
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
)

function imageUrl(daemon: DaemonHandle, file: string) {
  return `${daemon.url}/api/local-image?path=${encodeURIComponent(file)}`
}

describe("authenticated media", () => {
  it("requires authentication before looking up files", async () => {
    const daemon = await startTestDaemon()
    for (const url of [
      `${daemon.url}/api/artifacts/missing/content`,
      imageUrl(daemon, "/missing.png"),
    ]) {
      expect((await fetch(url)).status).toBe(401)
    }
  })
  it("serves PNG artifacts with bearer and session credentials", async () => {
    const daemon = await startTestDaemon()
    const file = path.join(tmpDir("media-"), "sample.png")
    writeFileSync(file, png)
    const artifact = daemon.store.artifacts.attach({
      ...createGraph(daemon.store),
      kind: "image",
      label: "sample",
      uri: pathToFileURL(file).href,
    })
    const url = `${daemon.url}/api/artifacts/${artifact.id}/content`
    const bearer = await fetch(url, { headers })
    const cookie = bearer.headers.get("set-cookie")?.split(";")[0] ?? ""
    expect(cookie).toBeTruthy()
    for (const response of [
      bearer,
      await fetch(url, { headers: { cookie } }),
    ]) {
      expect(response.status).toBe(200)
      expect(response.headers.get("content-type")).toBe("image/png")
      expect(response.headers.get("x-content-type-options")).toBe("nosniff")
      expect(response.headers.get("cache-control")).toBe(
        "private, max-age=3600",
      )
      expect(Buffer.from(await response.arrayBuffer())).toEqual(png)
    }
  })
  it("checks artifact IDs, file types and size", async () => {
    const daemon = await startTestDaemon({ attachmentSizeLimit: 8 })
    const graph = createGraph(daemon.store)
    const get = (id: string) =>
      fetch(`${daemon.url}/api/artifacts/${id}/content`, { headers })
    expect((await get("missing")).status).toBe(404)
    expect((await get("%ZZ")).status).toBe(400)
    const attach = (uri: string, metadata?: unknown) =>
      get(
        daemon.store.artifacts.attach({
          ...graph,
          kind: "file",
          label: "sample",
          uri,
          metadata,
        }).id,
      )
    expect((await attach("https://example.org/image.png")).status).toBe(404)
    const dir = tmpDir("media-")
    const svg = path.join(dir, "test.svg")
    writeFileSync(svg, "<svg/>")
    expect((await attach(svg)).headers.get("content-security-policy")).toBe(
      "sandbox",
    )
    const file = path.join(dir, "file")
    writeFileSync(file, "data")
    const download = await attach(file, { mimeType: "text/html" })
    expect(download.headers.get("content-disposition")).toBe("attachment")
    expect(download.headers.get("content-type")).toBe(
      "application/octet-stream",
    )
    expect(
      (await attach(file, { mimeType: "image/jpeg" })).headers.get(
        "content-type",
      ),
    ).toBe("image/jpeg")
    const big = path.join(dir, "big.png")
    writeFileSync(big, png)
    expect((await attach(big)).status).toBe(413)
    expect((await fetch(imageUrl(daemon, big), { headers })).status).toBe(413)
  })
  it("serves local paths and file URLs", async () => {
    const daemon = await startTestDaemon()
    const file = path.join(tmpDir("media-"), "a b.PNG")
    writeFileSync(file, png)
    for (const uri of [file, pathToFileURL(file).href]) {
      const response = await fetch(imageUrl(daemon, uri), { headers })
      expect(response.status).toBe(200)
      expect(response.headers.get("content-type")).toBe("image/png")
      expect(response.headers.get("content-length")).toBe(String(png.length))
      expect(response.headers.get("cache-control")).toBe("private, max-age=300")
      expect(response.headers.get("x-content-type-options")).toBe("nosniff")
      expect(Buffer.from(await response.arrayBuffer())).toEqual(png)
    }
  })
  it("rejects invalid, unsupported and missing paths", async () => {
    const daemon = await startTestDaemon()
    const dir = tmpDir("media-")
    const get = (file: string) => fetch(imageUrl(daemon, file), { headers })
    for (const file of ["", "relative.png", "/a\0.png", "file:///a%00.png"])
      expect((await get(file)).status).toBe(400)
    for (const name of [".env", "a.txt", "a.svg"]) {
      const file = path.join(dir, name)
      writeFileSync(file, "text")
      expect((await get(file)).status).toBe(403)
    }
    expect((await get(path.join(dir, "missing.png"))).status).toBe(404)
  })
})
