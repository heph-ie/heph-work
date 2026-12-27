import { execFileSync } from "node:child_process"
import { once } from "node:events"
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs"
import { createServer } from "node:http"
import path from "node:path"
import { expect, type Page, test } from "@playwright/test"
import {
  freePort,
  initGitRepo,
  rmTmp,
  rpcCall,
  runCli,
  seedWorkbench,
  startDaemon,
  TEST_TOKEN,
  tmpRoot,
} from "./fixtures/daemon-harness.js"

test.use({ locale: "en-US" })
const fixture = path.join(
  import.meta.dirname,
  "fixtures/sample-dsh-react-plugin",
)
async function withPlugin(
  page: Page,
  dir: string,
  exercise: (url: string, homeDir: string) => Promise<void>,
) {
  const homeDir = tmpRoot("react-slot")
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  page.on("console", (msg) => {
    if (
      msg.type() === "error" ||
      /invalid hook call|multiple copies of react/i.test(msg.text())
    )
      errors.push(msg.text())
  })
  try {
    await runCli(homeDir, [
      "--profile",
      "desktop",
      "plugin",
      "add",
      `dir:${dir}`,
    ])
    const daemon = await startDaemon({
      homeDir,
      port: await freePort(),
      presets: { "claude-code": { scenario: "background" } },
    })
    try {
      await exercise(daemon.url, homeDir)
    } finally {
      await page.close()
      await daemon.stop()
      expect(errors).toEqual([])
    }
  } finally {
    rmTmp(homeDir)
  }
}

test("Settings tracks locale revisions and readonly system theme", async ({
  page,
}) => {
  await withPlugin(page, fixture, async (url) => {
    const id = (key: string) => page.getByTestId(key)
    await page.goto(`${url}/?token=${TEST_TOKEN}`)
    await id("onboarding-skip").click()
    for (const colorScheme of ["light", "dark", "light"] as const) {
      await page.emulateMedia({ colorScheme })
      await expect(id("sample-portal")).toHaveAttribute(
        "data-theme",
        colorScheme,
      )
    }
    await id("sidebar-settings-button").click()
    const section = id("nav-settings-panel-sample-dsh-react-plugin")
    await expect(
      section.locator('[data-compat-surface="settings.section.icon"] svg'),
    ).toBeVisible()
    await section.click()
    await expect(id("sample-settings")).toHaveCSS("color", "rgb(45, 78, 90)")
    const portal = id("sample-portal")
    await expect(portal).toHaveAttribute("data-readonly", "true")
    await expect(portal).toHaveAttribute("data-active", "en")
    await expect(portal).toHaveAttribute("data-locales", "zh,en")
    await expect(portal).toHaveAttribute("data-revision", "0")
    await id("nav-settings-preferences").click()
    await page.getByText("简体中文", { exact: true }).click()
    await expect(portal).toHaveAttribute("data-active", "zh")
    await expect(portal).toHaveAttribute("data-revision", "1")
  })
})

async function openSample(page: Page, url: string, homeDir: string) {
  const repoPath = path.join(homeDir, "workspace")
  await initGitRepo(repoPath)
  const seed = await seedWorkbench({
    daemonUrl: url,
    repoPath,
    agents: [{ name: "writer", providerId: "claude-code" }],
  })
  await page.goto(`${url}/?token=${TEST_TOKEN}`)
  return seed
}

test("React slots share compact chrome and render menus, dialogs and toasts", async ({
  page,
}) => {
  await withPlugin(page, fixture, async (url, homeDir) => {
    const id = (key: string) => page.getByTestId(key)
    const seed = await openSample(page, url, homeDir)
    await id("sidebar-settings-button").click()
    await id("nav-settings-panel-sample-dsh-react-plugin").click()
    await page.getByText("Count 0").click()
    await expect(page.getByText("Count 1")).toBeVisible()
    await page.getByText("Sample menu").click()
    await page.getByText("Open modal").click()
    await page.getByRole("dialog").getByText("Show toast").click()
    await expect(page.getByText("Sample toast")).toBeVisible()
    await id("sidebar-back-button").click()
    await page.getByText("Sample panel", { exact: true }).click()
    await expect(page.getByText("Sample main")).toBeVisible()
    await page.getByText("Open sample overlay").click()
    const close = page.getByText("Close sample overlay")
    await expect(close).toBeVisible()
    const surface = page
      .locator('[data-compat-surface="shell.overlay"]')
      .filter({ has: close })
    await expect.poll(async () => (await surface.boundingBox())?.y).toBe(54)
    await close.click()
    await expect(close).toHaveCount(0)
    await id(`nav-channel-${seed.channel.id}`).click()
    await expect(page.getByText("Sample dock")).toBeVisible()
    await id("inspector-toggle-button").click()
    await page.getByRole("tab", { name: "Sample inspector" }).click()
    await expect(page.getByText("Inspector content")).toBeVisible()
  })
})

test("Readonly loader, host command card and HTTP human approval", async ({
  page,
}) => {
  await withPlugin(page, fixture, async (url, homeDir) => {
    const id = (key: string) => page.getByTestId(key)
    const seed = await openSample(page, url, homeDir)
    expect(
      await rpcCall(url, "dsh.skills.list", { capabilities: { skills: true } }),
    ).toContain("hello-dsh")
    await id(`nav-channel-${seed.channel.id}`).click()
    await id("composer-input").fill("/hello-dsh world")
    await id("composer-input").press("Enter")
    await expect(id("sample-card")).toHaveText("Hello, world!")
    await id("composer-input").fill("show tools")
    await id("composer-input").press("Enter")
    await expect(id("sample-tool")).toHaveText("Background watcher")
    await expect(id("sample-node")).toHaveText("spawned background work")
    const response = await page.request.post(
      `${url}/sample-dsh/approve?token=${TEST_TOKEN}`,
      {
        data: {
          workspaceId: seed.workspaceId,
          threadId: seed.channel.threadId,
        },
      },
    )
    expect(response.ok()).toBeTruthy()
    expect(await response.json()).toMatchObject({
      kind: "permission",
      status: "pending",
      threadId: seed.channel.threadId,
    })
    await id("nav-needs-you").click()
    await expect(id("needs-you-inbox")).toContainText("Approve sample action")
  })
})

const rejected = [
  {
    id: "sample-remotes",
    name: "Remote preview",
    field: "inject",
    token: "@deepseek-ai/dsh-api-remotes",
  },
  {
    id: "sample-external",
    name: "External preview",
    field: "external",
    token: "unknown-client-module",
  },
  {
    id: "sample-dock",
    name: "Dock preview",
    field: "inject",
    token: "@deepseek-ai/dsh-client-ui-dockkit",
  },
].map(({ id, name, field, token }) => ({
  id,
  name,
  token,
  manifest: {
    name: id,
    version: "1.0.0",
    type: "module",
    main: "./index.js",
    dsh: { client: { [field]: [token] } },
  },
}))

test("daemon rejects unsupported declarations before loading host entries", async ({
  page,
}) => {
  const homeDir = tmpRoot("unsupported")
  try {
    for (const { id, manifest } of rejected) {
      const dir = path.join(homeDir, id)
      mkdirSync(dir)
      writeFileSync(path.join(dir, "package.json"), JSON.stringify(manifest))
      writeFileSync(
        path.join(dir, "index.js"),
        'throw new Error("unexpected host entry execution")',
      )
      await runCli(homeDir, [
        "--profile",
        "desktop",
        "plugin",
        "add",
        `dir:${dir}`,
      ])
    }
    const daemon = await startDaemon({ homeDir, port: await freePort() })
    try {
      await page.goto(`${daemon.url}/?token=${TEST_TOKEN}`)
      await page.getByTestId("onboarding-skip").click()
      await page.getByTestId("sidebar-settings-button").click()
      await page.getByTestId("nav-settings-plugins").click()
      for (const { id, token } of rejected) {
        const row = page.getByTestId(`plugin-row-${id}`)
        await expect(row.getByText("Error", { exact: true })).toBeVisible()
        await row.click()
        await expect(page.getByTestId("plugin-error-detail")).toContainText(
          token,
        )
      }
    } finally {
      await daemon.stop()
    }
  } finally {
    rmTmp(homeDir)
  }
})

test("offline Discover preserves manifest verdicts through install and restart", async ({
  page,
}) => {
  const manifest = JSON.parse(
    readFileSync(path.join(fixture, "package.json"), "utf8"),
  )
  const { name, version }: { name: string; version: string } = manifest
  const origin = `http://127.0.0.1:${await freePort()}`
  const broken = "sample-unverified-broken"
  const catalog = [
    { npm: broken, name: "Broken entry" },
    { id: name, name: "Sample React", repo: `${origin}/sample/package.json` },
    ...rejected.map(({ id, name }) => ({
      id,
      name,
      repo: `${origin}/${id}/package.json`,
    })),
  ]
  // A successful inspection recommends npm:<name>. Serve the actual fixture
  // through a private loopback registry so the install uses the real resolver.
  const root = tmpRoot("discover")
  const brokenDir = path.join(root, broken)
  mkdirSync(brokenDir)
  const brokenManifest = {
    name: broken,
    version,
    type: "module",
    main: "./index.js",
  }
  writeFileSync(
    path.join(brokenDir, "package.json"),
    JSON.stringify(brokenManifest),
  )
  writeFileSync(
    path.join(brokenDir, "index.js"),
    'export default function apply(){throw new Error("Broken entry failed")}',
  )
  const routes = new Map<string, unknown>([
    ["/catalog.json", catalog],
    ["/broken/package.json", brokenManifest],
    ["/sample/package.json", manifest],
  ])
  for (const { id, manifest } of rejected)
    routes.set(`/${id}/package.json`, manifest)
  for (const [dir, pkg] of [
    [fixture, manifest],
    [brokenDir, brokenManifest],
  ] as const) {
    const tarball = `/${pkg.name}.tgz`
    routes.set(
      tarball,
      execFileSync("tar", [
        "-czf",
        "-",
        "-C",
        path.dirname(dir),
        path.basename(dir),
      ]),
    )
    routes.set(`/${pkg.name}`, {
      name: pkg.name,
      "dist-tags": { latest: version },
      versions: { [version]: { ...pkg, dist: { tarball: origin + tarball } } },
    })
  }
  const requests: string[] = []
  const server = createServer((req, res) => {
    const url = req.url ?? ""
    requests.push(url)
    const archive = routes.get(url)
    if (Buffer.isBuffer(archive)) {
      res.writeHead(200, { "content-type": "application/octet-stream" })
      res.end(archive)
      return
    }
    res.writeHead(routes.has(url) ? 200 : 404, {
      "content-type": "application/json",
    })
    res.end(JSON.stringify(routes.get(url) ?? {}))
  })
  server.listen(Number(new URL(origin).port), "127.0.0.1")
  await once(server, "listening")
  // Isolate the bundled community source and npm configuration to this daemon.
  const preload = `
    process.env.npm_config_registry = "${origin}/"
    process.env.npm_config_cache = process.env.HEPH_HOME + "/npm-cache"
    const request = globalThis.fetch
    globalThis.fetch = (input, init) =>
      String(input) === "https://registry.npmjs.org/${broken}/latest" ? request("${origin}/broken/package.json", init) :
      new URL(input).origin === "${origin}" ? request(input, init) : Response.json([])
  `
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined
  try {
    const options = {
      homeDir: root,
      port: await freePort(),
      preload: `data:text/javascript;base64,${Buffer.from(preload).toString("base64")}`,
    }
    daemon = await startDaemon(options)
    await page.goto(`${daemon.url}/?token=${TEST_TOKEN}`)
    await page.getByTestId("onboarding-skip").click()
    await page.getByTestId("sidebar-settings-button").click()
    await page.getByTestId("nav-settings-plugins").click()
    await page.getByRole("tab", { name: "Discover" }).click()
    await page.getByRole("button", { name: "Sources", exact: true }).click()
    const dialog = page.getByRole("dialog", { name: "Sources" })
    const url = `${origin}/catalog.json`
    await dialog.getByLabel("Catalog URL").fill(url)
    await dialog.getByRole("button", { name: "Add source" }).click()
    await expect(dialog.getByText(url)).toBeVisible()
    await dialog.getByRole("button", { name: "Close" }).click()

    const compatible = page.getByRole("switch", { name: "Only compatible" })
    const sample = page.getByRole("heading", { name: "Sample React" })
    await expect(sample).toBeVisible()
    const search = page.getByRole("searchbox", { name: "Search plugins" })
    const details = page.getByRole("button", { name: "Details", exact: true })
    const install = page.getByRole("button", { name: "Install", exact: true })
    await compatible.click()
    for (const { id, name, token } of rejected) {
      await search.fill(name)
      await expect(sample).toHaveCount(0)
      const heading = page.getByRole("heading", { name })
      await expect(heading).toBeVisible()
      expect(requests).not.toContain(`/${id}/package.json`)
      await details.click()
      await expect(
        page.getByText(`Missing capabilities · ${token}`),
      ).toBeVisible()
      await expect(page.getByText("Unsupported", { exact: true })).toBeVisible()
      expect(requests).toContain(`/${id}/package.json`)
      await expect(install).toBeDisabled()
      await compatible.click()
      await expect(heading).toHaveCount(0)
      await compatible.click()
    }
    await compatible.click()
    await search.fill("Sample React")
    await expect(sample).toBeVisible()
    await details.click()
    await expect(
      page.getByText("Partially supported", { exact: true }),
    ).toBeVisible()
    await expect(
      page.getByText(`npm:${name}@${version}`, { exact: true }),
    ).toBeVisible()
    await install.click()
    await expect(page.getByTestId("restart-daemon-button")).toBeVisible()
    expect(requests).toContain(`/${name}.tgz`)
    await search.fill("Broken entry")
    await expect(
      page.getByRole("heading", { name: "Broken entry" }),
    ).toBeVisible()
    await details.click()
    await expect(page.getByRole("region", { name: "Details" })).toBeVisible()
    await expect(page.getByText("Unverified", { exact: true })).toBeVisible()
    await install.click()
    await page.getByRole("tab", { name: "Installed" }).click()
    const row = page.getByTestId(`plugin-row-${broken}`)
    await expect(row).toBeVisible()
    expect(requests).toContain("/broken/package.json")
    async function restart() {
      await page.goto("about:blank")
      await daemon?.stop()
      daemon = await startDaemon(options)
      await page.goto(`${daemon.url}/?token=${TEST_TOKEN}`)
      await page.getByTestId("onboarding-skip").click()
      await page.getByTestId("sidebar-settings-button").click()
      await expect(page.getByTestId(`nav-settings-panel-${name}`)).toBeVisible()
      await page.getByTestId("nav-settings-plugins").click()
      await expect(page.getByTestId(`plugin-row-${name}`)).toBeVisible()
    }
    await restart()
    await expect(row.getByText("Error", { exact: true })).toBeVisible()
    await row.click()
    await expect(page.getByTestId("plugin-error-detail")).toContainText(
      "Broken entry failed",
    )
    await page.getByTestId(`plugin-remove-${broken}`).click()
    await expect(page.getByTestId("restart-daemon-button")).toBeVisible()
    await restart()
    await expect(row).toHaveCount(0)
  } finally {
    server.close()
    await daemon?.stop()
    rmTmp(root)
  }
})

const bundle = "/Users/terenceliu/.heph/plugins/dsh-market/client/client.js"
test("cached dshmarket 1.89.1 mounts Settings with a read-only host", async ({
  page,
}) => {
  test.skip(!existsSync(bundle), "No cached market client")
  test.skip(
    !readFileSync(bundle, "utf8").includes('CLIENT_VERSION = "1.89.1"'),
    "Cached client is not 1.89.1",
  )
  const dir = tmpRoot("market-stub")
  try {
    mkdirSync(path.join(dir, "client"))
    copyFileSync(bundle, path.join(dir, "client/client.js"))
    writeFileSync(
      path.join(dir, "index.js"),
      "export default function apply() {}",
    )
    writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({
        name: "dshmarket",
        version: "1.89.1",
        type: "module",
        main: "./index.js",
        exports: { ".": "./index.js", "./client": "./client/client.js" },
        dsh: { client: { platform: "web", inject: [] } },
      }),
    )
    await withPlugin(page, dir, async (url) => {
      await page.route("**/*", (route) => {
        const request = route.request()
        const target = new URL(request.url())
        if (target.origin !== url) return route.abort()
        if (!target.pathname.startsWith("/dsh-market/")) return route.continue()
        return route.fulfill({
          json:
            request.method() === "GET"
              ? {
                  settingsSection: true,
                  registry: {
                    plugins: [],
                    sources: [],
                    categories: {},
                    count: 0,
                  },
                  installed: {},
                  plugins: [],
                  entries: [],
                  catalogs: [],
                }
              : { ok: false },
        })
      })
      await page.goto(`${url}/?token=${TEST_TOKEN}`)
      await page.getByTestId("onboarding-skip").click()
      await page.getByTestId("sidebar-settings-button").click()
      await page.getByTestId("nav-settings-panel-market").click()
      await expect(
        page
          .locator('[data-compat-surface="settings.section"]')
          .getByRole("heading", { name: "Plugin Market" }),
      ).toBeVisible()
      await expect(
        page.locator('[data-compat-surface="settings.section"] input').first(),
      ).toBeVisible()
    })
  } finally {
    rmTmp(dir)
  }
})
