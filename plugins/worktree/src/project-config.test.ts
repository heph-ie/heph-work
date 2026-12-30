import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { createHostContext } from "@heph/kernel"
import { openStore } from "@heph/store"
import { describe, expect, it, onTestFinished } from "vitest"
import {
  managedWorktreePath,
  runGit,
  WorktreeManager,
  WorktreePlugin,
} from "./index.js"
import { parseProjectConfig, runWorktreeHook } from "./project-config.js"
import {
  applySharedDirectories,
  applyWorktreeInclude,
} from "./worktree-include.js"

function directory() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "heph-config-")))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  return root
}

function write(root: string, name: string, value: string) {
  const path = join(root, name)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, value)
}

async function repository(worktree = {}) {
  const root = directory()
  await runGit(root, ["init"])
  write(root, "heph.json", JSON.stringify({ worktree }))
  write(root, "tracked", "committed")
  write(root, ".gitignore", ".env\n.envrc\ncache/\nnested/\nsecret\n")
  await runGit(root, ["add", "-A"])
  await runGit(root, [
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.org",
    "commit",
    "-m",
    "init",
  ])
  return root
}

function workspace(rootPath: string) {
  const store = openStore(":memory:")
  onTestFinished(() => store.db.close())
  const { id: workspaceId } = store.workspaces.create({
    name: "Test Project",
    rootPath,
  })
  const agent = store.agents.create({
    workspaceId,
    name: "worker",
    providerId: "claude-code",
    permissionPolicy: "ask",
  })
  const channel = store.channels.create({
    workspaceId,
    kind: "channel",
    name: "core",
    leadAgentId: agent.id,
    memberAgentIds: [agent.id],
  })
  const thread = store.threads.create({ channelId: channel.id, workspaceId })
  return {
    store,
    input: { workspaceId, threadId: thread.id, repoPath: rootPath },
  }
}

describe("project config", () => {
  it("handles missing files, validates fields and enforces the byte limit", async () => {
    const root = directory()
    expect((await parseProjectConfig(root)).warnings).toEqual([])
    const config = {
      defaultEnvMode: "worktree",
      scripts: [{ name: "Build", command: "make", icon: "build" }],
    }
    write(root, "heph.json", JSON.stringify(config).padEnd(256 * 1024))
    expect(await parseProjectConfig(root)).toMatchObject({
      config,
      warnings: [],
    })
    for (const invalid of [
      "{",
      '{"worktree":{"setupPolicy":"always"}}',
      JSON.stringify({ scripts: Array(51).fill(config.scripts[0]) }),
      "{}".padEnd(256 * 1024 + 1),
    ]) {
      write(root, "heph.json", invalid)
      const result = await parseProjectConfig(root)
      expect(result.config).toBeUndefined()
      expect(result.warnings.join(" ")).toContain("heph.json")
    }
  })

  it("copies ignored literals and globs, protecting tracked files and existing destinations", async () => {
    const root = await repository()
    const dest = directory()
    write(root, ".gitignore", ".env\n.envrc\ntracked\n")
    write(root, ".env", "local")
    write(root, "apps/web/.envrc", "nested")
    write(root, "apps/api/.envrc", "primary")
    write(dest, "apps/api/.envrc", "keep")
    write(root, "untracked", "skip")
    write(
      root,
      ".worktreeinclude",
      "# rules\n\n.env\n**/.envrc\ntracked\nuntracked\n../secret\n.git/config\n",
    )
    const { copied, warnings } = await applyWorktreeInclude(root, dest)
    expect(copied.sort()).toEqual([".env", "apps/web/.envrc"])
    expect(warnings.length).toBeGreaterThanOrEqual(2)
    expect(readFileSync(join(dest, ".env"), "utf8")).toBe("local")
    expect(readFileSync(join(dest, "apps/api/.envrc"), "utf8")).toBe("keep")
    for (const name of ["tracked", "untracked", ".git"])
      expect(existsSync(join(dest, name))).toBe(false)
  })

  it("refuses symlinked control files and oversized copy candidates", async () => {
    const root = await repository()
    const dest = directory()
    symlinkSync(join(root, "heph.json"), join(dest, "heph.json"))
    expect(parseProjectConfig(dest).config).toBeUndefined()
    write(root, ".env", "")
    truncateSync(join(root, ".env"), 2 * 1024 ** 3 + 1)
    write(root, ".worktreeinclude", ".env")
    const result = await applyWorktreeInclude(root, dest)
    expect(result.warnings.join(" ")).toContain("2 GiB")
    expect(existsSync(join(dest, ".env"))).toBe(false)
  })

  it("rejects oversized include files before copying any entry", async () => {
    const root = await repository()
    const dest = directory()
    write(root, ".env", "secret")
    write(root, ".worktreeinclude", ".env\n#".padEnd(256 * 1024 + 1))
    const result = await applyWorktreeInclude(root, dest)
    expect(result.warnings.length).toBeGreaterThan(0)
    expect(existsSync(join(dest, ".env"))).toBe(false)
  })

  it("does not traverse source or destination symlinks or nested repositories", async () => {
    const root = await repository()
    const dest = directory()
    const outside = directory()
    write(outside, "secret", "private")
    symlinkSync(outside, join(root, "cache"), "dir")
    symlinkSync(outside, join(dest, "apps"), "dir")
    write(root, "apps/.env", "forbidden")
    write(root, "nested/.git", "gitdir: elsewhere")
    write(root, "nested/secret", "nested")
    write(
      root,
      ".worktreeinclude",
      "cache/secret\napps/.env\nnested/secret\n**/secret\n",
    )
    expect((await applyWorktreeInclude(root, dest)).copied).toEqual([])
    expect(existsSync(join(outside, ".env"))).toBe(false)
    await applySharedDirectories(root, dest, ["cache", "nested"])
    expect(existsSync(join(dest, "cache"))).toBe(false)
    expect(existsSync(join(dest, "nested"))).toBe(false)
  })

  it("shares only ignored directories and preserves existing paths", async () => {
    const root = await repository()
    const dest = directory()
    for (const name of ["apps/cache", "docs", "keep/cache"])
      write(root, join(name, "file"), "data")
    write(dest, "keep/cache", "existing")
    await applySharedDirectories(root, dest, [
      "apps/cache",
      "docs",
      "keep/cache",
      "../other",
      ".git",
      root,
    ])
    expect(lstatSync(join(dest, "apps/cache")).isSymbolicLink()).toBe(true)
    expect(realpathSync(join(dest, "apps/cache"))).toBe(
      join(root, "apps/cache"),
    )
    expect(readFileSync(join(dest, "keep/cache"), "utf8")).toBe("existing")
    expect(existsSync(join(dest, "docs"))).toBe(false)
    expect(existsSync(join(dest, ".git"))).toBe(false)
  })

  it.each(["auto", "skip"] as const)(
    "applies primary sharing and checkout setup before primary settle (%s)",
    async (policy) => {
      const report =
        'printf "%s\\n" "$HEPH_ROOT_PATH" "$HEPH_WORKTREE_PATH" "$HEPH_WORKSPACE_NAME" "$PWD"'
      const root = await repository({
        setup: `test -L cache && test -f .env && ${report} > setup.log`,
      })
      write(
        root,
        "heph.json",
        JSON.stringify({
          worktree: {
            sharedDirectories: ["cache"],
            settle: `${report} > "$HEPH_ROOT_PATH/settle.log"`,
          },
        }),
      )
      write(root, "cache/file", "data")
      write(root, ".env", "local")
      write(root, ".worktreeinclude", ".env")
      const { store, input } = workspace(root)
      const manager = new WorktreeManager(store, {
        worktreesRoot: join(directory(), "worktrees"),
        getSettings: async () => ({ worktreeSetupPolicy: policy }),
      })
      const wt = await manager.createForThread(input)
      const expected = [root, wt.path, "Test Project", wt.path, ""].join("\n")
      expect(realpathSync(join(wt.path, "cache"))).toBe(join(root, "cache"))
      expect(readFileSync(join(wt.path, ".env"), "utf8")).toBe("local")
      const setup = join(wt.path, "setup.log")
      if (policy === "auto") expect(readFileSync(setup, "utf8")).toBe(expected)
      else expect(existsSync(setup)).toBe(false)
      await expect(manager.removeWorktree(wt.id)).rejects.toThrow(/ignored/)
      await manager.removeWorktree(wt.id, { force: true })
      const settle = join(root, "settle.log")
      if (policy === "auto") expect(readFileSync(settle, "utf8")).toBe(expected)
      else expect(existsSync(settle)).toBe(false)
      expect(existsSync(wt.path)).toBe(false)
    },
  )

  it("times out stalled hooks and caps each captured stream", async () => {
    const root = directory()
    const env = {
      HEPH_ROOT_PATH: root,
      HEPH_WORKTREE_PATH: root,
      HEPH_WORKSPACE_NAME: "demo",
    }
    await expect(runWorktreeHook("sleep 10", env, root, 100)).rejects.toThrow(
      /timed out/i,
    )
    const result = await runWorktreeHook(
      'printf "%100000d" 1; printf "%100000d" 2 >&2',
      env,
      root,
    )
    for (const output of [result.stdout, result.stderr]) {
      expect(output.length).toBeGreaterThan(0)
      expect(output.length).toBeLessThan(100000)
    }
  })

  it("reconciles file preparation after an interrupted git worktree add", async () => {
    const root = await repository({
      setup: "test -f .env && touch initialized",
    })
    write(root, ".env", "local")
    write(root, ".worktreeinclude", ".env")
    const { store, input } = workspace(root)
    const worktreesRoot = directory()
    const path = managedWorktreePath(root, input.threadId, worktreesRoot)
    await runGit(root, [
      "worktree",
      "add",
      "-b",
      `heph/${input.threadId}`,
      path,
    ])
    const manager = new WorktreeManager(store, { worktreesRoot })
    const tree = await manager.createForThread(input)
    expect(tree.path).toBe(path)
    expect(readFileSync(join(path, ".env"), "utf8")).toBe("local")
    expect(existsSync(join(path, "initialized"))).toBe(true)
  })

  it.each(["async", "wait"])(
    "drains %s setup on plugin disposal and never replays an interrupted hook",
    async (setupPolicy) => {
      const root = await repository({
        setupPolicy,
        setup: 'echo $$ > "$HEPH_ROOT_PATH/pid"; sleep 30',
      })
      const { store, input } = workspace(root)
      const homeDir = directory()
      write(homeDir, "test.cordis.patch.yml", "plugins: {}\n")
      const ctx = createHostContext({
        store,
        homeDir,
        profilesDir: homeDir,
        profile: "test",
      })
      const fiber = ctx.plugin(WorktreePlugin)
      await fiber.settle()
      const manager = ctx.worktree.manager
      const worktreesRoot = join(homeDir, "worktrees")
      const path = managedWorktreePath(root, input.threadId, worktreesRoot)
      const alias = join(homeDir, "alias")
      const provision = manager.createForThread(input).then(
        (tree) => tree.path,
        (error) => String(error),
      )
      const pidFile = join(root, "pid")
      try {
        await expect
          .poll(() => existsSync(pidFile), { timeout: 4000 })
          .toBe(true)
        if (setupPolicy === "async") expect(await provision).toBe(path)
        symlinkSync(path, alias)
        expect((await manager.inspectConsumers(alias)).blockers).toContain(
          "setup",
        )
      } finally {
        await fiber.dispose()
      }
      const pid = Number(readFileSync(pidFile, "utf8").trim())
      expect(() => process.kill(pid, 0)).toThrow()
      expect((await manager.inspectConsumers(alias)).blockers).toEqual([])
      if (setupPolicy === "wait") {
        expect(await provision).toMatch(/disposed/)
        expect(store.worktrees.list()).toEqual([])
        const restarted = new WorktreeManager(store, { worktreesRoot })
        await expect(restarted.createForThread(input)).rejects.toThrow(
          /Interrupted setup/,
        )
      }
    },
  )

  it("waits for async setup termination before running settle on forced removal", async () => {
    const root = await repository({
      setupPolicy: "async",
      setup: 'echo $$ > "$HEPH_ROOT_PATH/pid"; sleep 30',
      settle:
        'if ! kill -0 "$(cat "$HEPH_ROOT_PATH/pid")" 2>/dev/null; then touch "$HEPH_ROOT_PATH/drained"; fi',
    })
    const { store, input } = workspace(root)
    const manager = new WorktreeManager(store, { worktreesRoot: directory() })
    try {
      const tree = await manager.createForThread(input)
      await expect.poll(() => existsSync(join(root, "pid"))).toBe(true)
      await manager.removeWorktree(tree.id, { force: true })
      expect(existsSync(join(root, "drained"))).toBe(true)
    } finally {
      await manager.dispose()
    }
  })

  it("logs asynchronous setup failure after returning the new worktree", async () => {
    const root = await repository({
      setupPolicy: "async",
      setup: "while ! test -f ready; do sleep 0.05; done; exit 8",
    })
    const { store, input } = workspace(root)
    const warnings: string[] = []
    const manager = new WorktreeManager(store, {
      worktreesRoot: join(directory(), "worktrees"),
      logger: (message) => warnings.push(message),
    })
    const wt = await manager.createForThread(input)
    try {
      expect(warnings).toEqual([])
      write(wt.path, "ready", "")
      await expect.poll(() => warnings.join(" ")).toMatch(/setup/i)
    } finally {
      await manager.removeWorktree(wt.id, { force: true })
    }
  })

  it("logs failed hooks without losing the binding or blocking cleanup", async () => {
    const root = await repository({
      setup: "false\ntouch unexpected",
      settle: "exit 7",
    })
    const { store, input } = workspace(root)
    const warnings: string[] = []
    const manager = new WorktreeManager(store, {
      worktreesRoot: join(directory(), "worktrees"),
      logger: (message) => warnings.push(message),
    })
    const wt = await manager.createForThread(input)
    expect(store.threads.get(input.threadId)?.worktreeId).toBe(wt.id)
    expect(existsSync(join(wt.path, "unexpected"))).toBe(false)
    expect(warnings.length).toBeGreaterThan(0)
    const count = warnings.length
    await manager.removeWorktree(wt.id)
    expect(warnings.length).toBeGreaterThan(count)
    expect(existsSync(wt.path)).toBe(false)
  })

  it("dispatches workspace.projectConfig using the stored workspace root", async () => {
    const root = await repository({
      setup: "touch setup.log",
      settle: 'touch "$HEPH_ROOT_PATH/settled"',
    })
    write(root, ".worktreeinclude", "# secrets\n.env\n\n**/.envrc\n")
    const { store, input } = workspace(root)
    const homeDir = directory()
    write(homeDir, "test.cordis.patch.yml", "plugins: {}\n")
    const ctx = createHostContext({
      store,
      homeDir,
      profilesDir: homeDir,
      profile: "test",
    })
    await ctx.plugin(WorktreePlugin)
    await ctx.start()
    try {
      const inspect = (workspaceId: string) =>
        ctx.rpc.dispatch("workspace.projectConfig", { workspaceId })
      expect(await inspect(input.workspaceId)).toMatchObject({
        hasHephJson: true,
        hasWorktreeInclude: true,
        includeCount: 2,
        config: { worktree: { setup: "touch setup.log" } },
        warnings: [],
      })
      await expect(inspect("missing")).rejects.toThrow()
      let policy = "skip"
      ctx.rpc.register({
        method: "settings.get",
        handler: () => ({ worktreeSetupPolicy: policy }),
      })
      const wt = await ctx.worktree.createForThread(input)
      expect(existsSync(join(wt.path, "setup.log"))).toBe(false)
      policy = "auto"
      await ctx.worktree.removeWorktree(wt.id)
      expect(existsSync(join(root, "settled"))).toBe(true)
    } finally {
      await ctx.dispose()
    }
  })
})
