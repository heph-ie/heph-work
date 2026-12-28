import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { pathToFileURL } from "node:url"
import * as zlib from "node:zlib"
import type { HephHostContext, RpcMethodSpec } from "@heph/plugin-sdk/host"
import { afterEach, expect, it, vi } from "vitest"
import host from "./host.js"

type Item = {
  source: string
  locator: string
  externalSessionId?: string
}
type Payload = {
  providerId: string
  externalSessionId: string
  title: string
  messages: { role: string; body: string }[]
}
const temporary: string[] = []
afterEach(() => {
  for (const dir of temporary.splice(0))
    rmSync(dir, { recursive: true, force: true })
})

function lines(...rows: unknown[]) {
  return rows.map((row) => JSON.stringify(row)).join("\n")
}

function fixture() {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), "session-import-")))
  temporary.push(temp)
  const root = join(temp, "repo")
  const tree = join(temp, "tree")
  const nested = join(root, ".trees", "task")
  const removed = join(temp, "removed")
  const sibling = `${root}-2`
  for (const path of [root, tree, nested, removed, sibling])
    mkdirSync(path, { recursive: true })
  const input = {
    workspaceId: "w",
    claudeDir: join(temp, "claude", "projects"),
    codexDir: join(temp, "codex", "sessions"),
    opencodeDbPath: join(temp, "opencode.db"),
    antigravityDirs: [join(temp, "cli"), join(temp, "desktop")],
  }
  const threads = new Map<string, string>()
  const sessions = new Map<string, Payload>()
  const persist = vi.fn((payload: Payload) => {
    const n = persist.mock.calls.length
    const channelId = `c${n}`
    const threadId = `t${n}`
    threads.set(channelId, threadId)
    sessions.set(threadId, payload)
    return {
      workspaceId: "w",
      channelId,
      threadId,
      title: payload.title,
      importedMessages: payload.messages.length,
    }
  })
  const methods: Record<string, RpcMethodSpec["handler"]> = {}
  const storage = new Map<string, unknown>()
  host({
    storage: {
      readJson: (name: string) => structuredClone(storage.get(name)),
      writeJson: (name: string, value: unknown) =>
        storage.set(name, structuredClone(value)),
    },
    rpc: {
      register({ method, handler }: RpcMethodSpec) {
        methods[method] = handler
      },
      async dispatch(method: string, params: Record<string, unknown>) {
        switch (method) {
          case "workspace.list":
            return [{ id: "w", name: "Project", rootPath: root }]
          case "worktree.listByWorkspace":
            expect(params.workspaceId).toBe("w")
            return [
              { id: "tree", status: "active", path: tree },
              { id: "nested", status: "active", path: nested },
              { status: "removed", path: removed },
            ]
          case "thread.listExternalSessions":
            expect(params.workspaceId).toBe("w")
            return [...threads.entries()].flatMap(([channelId, threadId]) => {
              const session = sessions.get(threadId)
              return session
                ? [
                    {
                      channelId,
                      threadId,
                      providerId: session.providerId,
                      externalSessionId: session.externalSessionId,
                    },
                  ]
                : []
            })
          case "channel.list":
            expect(params.workspaceId).toBe("w")
            return [...threads.keys()].map((id) => ({ id }))
          case "thread.list": {
            const id = threads.get(String(params.channelId))
            return id ? [{ id, channelId: params.channelId }] : []
          }
          case "thread.importTranscript":
            return persist(params as Payload)
          default:
            throw new Error(method)
        }
      },
    },
  } as unknown as HephHostContext)
  async function scan(options: Record<string, unknown> = {}) {
    return (await methods["sessionImport.scanProject"]({
      ...input,
      ...options,
    })) as { sessions: (Item & { isWorktree: boolean })[] }
  }
  async function load(...items: Item[]) {
    return methods["sessionImport.importSelected"]({
      ...input,
      items: items.map(({ source, locator, externalSessionId }) => ({
        source,
        locator,
        externalSessionId,
      })),
    })
  }
  function claude(
    sessionId: string,
    cwd = root,
    bucket = cwd.replace(/[^a-zA-Z0-9]/g, "-"),
  ) {
    const locator = resolve(input.claudeDir, bucket, `${sessionId}.jsonl`)
    mkdirSync(dirname(locator), { recursive: true })
    const record = {
      sessionId,
      cwd,
      type: "user",
      message: { role: "user", content: "Question\nDetails" },
    }
    writeFileSync(
      locator,
      "{bad\n" +
        lines(
          { ...record, isMeta: true },
          { ...record, isSidechain: true },
          record,
          {
            sessionId,
            cwd,
            type: "assistant",
            message: {
              role: "assistant",
              content: [{ type: "text", text: "Answer" }],
            },
          },
          { type: "custom-title", sessionId, customTitle: "Review" },
        ),
    )
    return { source: "claude", externalSessionId: sessionId, locator }
  }
  return {
    input,
    root,
    tree,
    nested,
    removed,
    sibling,
    scan,
    load,
    claude,
    persist,
    threads,
    storage,
  }
}

it("matches canonical project descendants and marks the most specific active worktree", async () => {
  const { root, tree, nested, removed, sibling, scan, claude } = fixture()
  const alias = join(tree, "alias")
  symlinkSync(sibling, alias, "junction")
  claude("main")
  claude("sub", join(root, "packages", "工具+ui"), "hashed-bucket")
  claude("nested", join(nested, "src"))
  claude("linked", tree)
  claude("gone", removed)
  claude("other", sibling)
  claude("escaped", alias)
  const result = await scan()
  expect(result).toMatchObject({
    workspaceId: "w",
    workspaceName: "Project",
    rootPath: root,
  })
  expect(
    Object.fromEntries(
      result.sessions.map((s) => [s.externalSessionId, s.isWorktree]),
    ),
  ).toEqual({ main: false, sub: false, nested: true, linked: true })
  expect(
    (await scan({ includeWorktrees: false })).sessions.some(
      (s) => s.externalSessionId === "linked",
    ),
  ).toBe(false)
  expect((await scan({ limit: 1 })).sessions).toHaveLength(1)
  await expect(scan({ workspaceId: "unknown" })).rejects.toThrow()
})

it("persists provider identity, skips duplicates and allows reimport after thread or channel deletion", async () => {
  const { scan, claude, load, persist, threads, storage, root } = fixture()
  const item = claude("a")
  expect((await scan()).sessions).toMatchObject([
    { ...item, status: "new", messageCount: 2, title: "Review" },
  ])
  expect(await load(item, item)).toMatchObject({
    imported: [
      {
        source: "claude",
        externalSessionId: "a",
        channelId: "c1",
        threadId: "t1",
        importedMessages: 2,
      },
    ],
    skipped: 1,
  })
  expect(persist).toHaveBeenCalledWith({
    workspaceId: "w",
    providerId: "claude-code",
    title: "Review",
    repoPath: root,
    externalSessionId: "a",
    messages: [
      { role: "user", body: "Question\nDetails" },
      { role: "assistant", body: "Answer" },
    ],
  })
  expect(storage.has("imported-sessions")).toBe(true)
  expect((await scan()).sessions).toMatchObject([
    { status: "imported", existingThreadId: "t1", existingChannelId: "c1" },
  ])
  expect(await load(item)).toEqual({ imported: [], skipped: 1, failed: [] })
  threads.set("c1", "replacement")
  expect((await scan()).sessions).toMatchObject([{ status: "new" }])
  await load(item)
  threads.clear()
  expect((await scan()).sessions).toMatchObject([{ status: "new" }])
  expect(persist).toHaveBeenCalledTimes(2)
})

it("rejects overlapping imports before either can insert twice", async () => {
  const { load, claude, persist } = fixture()
  const item = claude("a")
  const first = load(item)
  await expect(load(item)).rejects.toThrow(/progress|busy|import/i)
  await first
  expect(persist).toHaveBeenCalledTimes(1)
})

it("revalidates paths, identity and cwd at import time and releases the lock after rejection", async () => {
  const { claude, load, root, sibling, persist, scan } = fixture()
  const item = claude("safe")
  const changed = claude("changed", root, "bucket")
  expect((await scan()).sessions).toContainEqual(
    expect.objectContaining(changed),
  )
  claude("changed", sibling, "bucket")
  const outside = claude("outside", root, sibling)
  const rollout = join(sibling, "rollout.jsonl")
  writeFileSync(
    rollout,
    lines(
      { type: "session_meta", payload: { cwd: root, id: "outside" } },
      {
        type: "event_msg",
        payload: { type: "user_message", message: "Private" },
      },
    ),
  )
  const link = join(dirname(item.locator), "link.jsonl")
  symlinkSync(outside.locator, link)
  symlinkSync(sibling, join(dirname(item.locator), "escape"), "junction")
  claude("outside")
  mkdirSync(join(sibling, "sub"))
  symlinkSync(
    join(sibling, "sub"),
    join(dirname(item.locator), "sub"),
    "junction",
  )
  for (const invalid of [
    { ...outside, locator: `${dirname(item.locator)}/sub/../outside.jsonl` },
    changed,
    outside,
    { ...outside, locator: link },
    {
      ...outside,
      locator: join(dirname(item.locator), "escape", "outside.jsonl"),
    },
    { ...item, externalSessionId: "forged" },
    claude("wrong", sibling),
    { ...outside, source: "codex", locator: rollout },
    { ...outside, source: "opencode" },
  ])
    expect(await load(invalid)).toMatchObject({
      failed: [{ locator: invalid.locator }],
    })
  expect(persist).not.toHaveBeenCalled()
  await load(item)
  expect(persist).toHaveBeenCalledTimes(1)
})

it("bounds long transcripts while preserving the initial request and recent turns", async () => {
  const { claude, root, load, persist } = fixture()
  const item = claude("large")
  writeFileSync(
    item.locator,
    lines(
      ...Array.from({ length: 600 }, (_, i) => ({
        cwd: root,
        sessionId: "large",
        type: "user",
        message: { role: "user", content: `${i} ${"x".repeat(4000)}` },
      })),
    ),
  )
  await load(item)
  const { messages } = persist.mock.calls[0][0]
  expect(messages.length).toBeLessThanOrEqual(500)
  expect(messages[0].body).toMatch(/^0 /)
  expect(messages.at(-1)?.body).toMatch(/^599 /)
})

it.each([".jsonl", ".jsonl.zst"])(
  "reads Codex %s with indexed titles and collapses mirrored events",
  async (extension) => {
    if (extension.endsWith(".zst") && !zlib.zstdCompressSync) return
    const { input, root, sibling, scan, load, persist } = fixture()
    const dir = extension.endsWith(".zst")
      ? join(dirname(input.codexDir), "archived_sessions")
      : join(input.codexDir, "2026", "12", "28")
    mkdirSync(dir, { recursive: true })
    const id = "12277773-b62e-4849-8ea4-213f03d7375b"
    writeFileSync(
      join(dirname(input.codexDir), "session_index.jsonl"),
      lines({ id, thread_name: "Indexed" }),
    )
    const response = (role: string, text: string) => ({
      type: "response_item",
      payload: {
        type: "message",
        role,
        content: [
          { type: role === "user" ? "input_text" : "output_text", text },
        ],
      },
    })
    const event = (type: string, message: string) => ({
      type: "event_msg",
      payload: { type, message },
    })
    const data = lines(
      { type: "session_meta", payload: { cwd: root, id } },
      response(
        "user",
        "# AGENTS.md instructions for " +
          root +
          "\n\n<INSTRUCTIONS>skip</INSTRUCTIONS>",
      ),
      response("user", "<environment_context>hidden</environment_context>"),
      response("user", "Question"),
      event("user_message", "Question"),
      event("agent_message", "Answer"),
      response("assistant", "Answer"),
    )
    writeFileSync(
      join(dir, `rollout-${id}${extension}`),
      extension.endsWith(".zst") ? zlib.zstdCompressSync(data) : data,
    )
    writeFileSync(
      join(dir, "rollout-other.jsonl"),
      lines(
        { type: "session_meta", payload: { cwd: sibling, id: "other" } },
        response("user", "ignored"),
      ),
    )
    const { sessions } = await scan()
    expect(sessions).toMatchObject([
      {
        source: "codex",
        externalSessionId: id,
        title: "Indexed",
        messageCount: 2,
      },
    ])
    await load(sessions[0])
    expect(persist.mock.calls[0][0]).toMatchObject({
      providerId: "codex",
      externalSessionId: id,
      messages: [
        { role: "user", body: "Question" },
        { role: "assistant", body: "Answer" },
      ],
    })
  },
)

it("tolerates missing and corrupt OpenCode databases without creating files", async () => {
  const { input, scan } = fixture()
  expect((await scan()).sessions).toEqual([])
  writeFileSync(input.opencodeDbPath, "bad db", { flag: "wx" })
  expect((await scan()).sessions).toEqual([])
})

it("excludes archived, child and foreign v2 IDs even when legacy rows are active and local", async () => {
  const { input, root, tree, sibling, load, persist, scan } = fixture()
  const db = new DatabaseSync(input.opencodeDbPath)
  try {
    db.exec(`
      CREATE TABLE session_v2(id, directory, path, title, parent_id, time_archived, time_created, time_updated);
      CREATE TABLE session_message(id, session_id, type, seq, time_created, data);
      CREATE TABLE session_part(message_id, type, ordinal, data);
      CREATE TABLE session(id, directory, parent_id, time_archived, time_created, time_updated);
      CREATE TABLE message(id, session_id, time_created, data);
      CREATE TABLE part(id, message_id, time_created, data);
    `)
    for (const [id, parent, archived, cwd] of [
      ["current", null, null, tree],
      ["child", "current", null, root],
      ["archived", null, 1, root],
      ["other", null, null, sibling],
    ] as const) {
      db.prepare(
        "INSERT INTO session_v2 VALUES (?, NULL, ?, 'Current', ?, ?, 1000, 4000)",
      ).run(id, cwd, parent, archived)
      db.prepare(
        `INSERT INTO session_message VALUES (?, ?, 'user', 1, 20, '{"text":"Start"}')`,
      ).run(id, id)
      db.prepare("INSERT INTO session VALUES (?, ?, ?, ?, 1000, 2000)").run(
        id,
        root,
        null,
        null,
      )
      db.prepare(`INSERT INTO message VALUES (?, ?, 1, '{"role":"user"}')`).run(
        id,
        id,
      )
      db.prepare(
        `INSERT INTO part VALUES (?, ?, 1, '{"type":"text","text":"Old"}')`,
      ).run(id, id)
    }
    db.prepare(
      "INSERT INTO session VALUES ('legacy', ?, NULL, NULL, 1000, 2000)",
    ).run(root)
    db.exec(`
      INSERT INTO session_message VALUES
        ('a','current','assistant',2,10,'{}'),
        ('b','current','user',3,30,'{"content":"More"}'),
        ('c','current','assistant',4,40,'{"content":"Done"}');
      INSERT INTO session_part VALUES
        ('a','text',2,'{"text":"two"}'),
        ('a','text',1,'{"text":"one"}'),
        ('a','text',3,'{"synthetic":true,"text":"hidden"}'),
        ('a','tool',4,'{"text":"ignored"}');
      INSERT INTO message VALUES
        ('u','legacy',1,'{"role":"user"}'),
        ('r','legacy',2,'{"role":"assistant"}');
      INSERT INTO part VALUES
        ('p1','u',1,'{"type":"text","text":"Legacy"}'),
        ('p2','u',2,'{"type":"text","synthetic":1,"text":"hidden"}'),
        ('p3','r',3,'{"type":"text","text":"Reply"}');
    `)
  } finally {
    db.close()
  }
  const { sessions } = await scan()
  expect(sessions).toMatchObject([
    {
      source: "opencode",
      locator: "opencode:current",
      externalSessionId: "current",
      title: "Current",
      messageCount: 4,
      isWorktree: true,
    },
    {
      source: "opencode",
      locator: "opencode:legacy",
      externalSessionId: "legacy",
      messageCount: 2,
      isWorktree: false,
    },
  ])
  for (const id of [
    "other",
    "archived",
    "child",
    "unknown",
    "../opencode.db",
  ]) {
    expect(
      await load({ source: "opencode", locator: `opencode:${id}` }),
    ).toMatchObject({ failed: [{ locator: `opencode:${id}` }] })
  }
  expect(persist).not.toHaveBeenCalled()
  await load(...sessions)
  expect(persist.mock.calls[0][0]).toMatchObject({
    providerId: "opencode",
    externalSessionId: "current",
    repoPath: tree,
    messages: [
      { role: "user", body: "Start" },
      { role: "assistant", body: "one\ntwo" },
      { role: "user", body: "More" },
      { role: "assistant", body: "Done" },
    ],
  })
  expect(persist.mock.calls[1][0].messages).toEqual([
    { role: "user", body: "Legacy" },
    { role: "assistant", body: "Reply" },
  ])
})

it("recovers native ids from filenames and ignores a partially written final line", async () => {
  const { input, root, claude, scan, load, persist } = fixture()
  const id = "e1f5fbae-40d8-4d59-ac67-ea7b326ce3cc"
  const { locator } = claude(id)
  writeFileSync(
    locator,
    `${lines({
      type: "user",
      cwd: root,
      message: { role: "user", content: "Start here\nOther details" },
    })}\n{"type":`,
  )
  mkdirSync(input.codexDir, { recursive: true })
  writeFileSync(
    join(input.codexDir, `rollout-2026-12-28T18-24-00-${id}.jsonl`),
    lines(
      { type: "session_meta", payload: { cwd: root } },
      {
        type: "event_msg",
        payload: { type: "user_message", message: "Codex question" },
      },
    ),
  )
  const { sessions } = await scan()
  expect(sessions).toHaveLength(2)
  expect(sessions).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        source: "claude",
        externalSessionId: id,
        title: "Start here",
      }),
      expect.objectContaining({
        source: "codex",
        externalSessionId: id,
        title: "Codex question",
      }),
    ]),
  )
  await load(...sessions)
  expect(persist).toHaveBeenCalledTimes(2)
})

it("rejects a redirected Codex archive and ignores an incomplete final line", async () => {
  const { input, root, sibling, scan, load } = fixture()
  mkdirSync(input.codexDir, { recursive: true })
  const body = lines(
    { type: "session_meta", payload: { cwd: root, id: "a" } },
    { type: "event_msg", payload: { type: "user_message", message: "Valid" } },
  )
  const name = join(sibling, "outside.jsonl")
  writeFileSync(name, body)
  symlinkSync(
    sibling,
    join(dirname(input.codexDir), "archived_sessions"),
    "junction",
  )
  writeFileSync(join(input.codexDir, "test.jsonl"), `${body}\n{"partial"`)
  expect(await load({ source: "codex", locator: name })).toMatchObject({
    failed: [{ locator: name }],
  })
  expect((await scan()).sessions).toMatchObject([
    { title: "Valid", locator: join(input.codexDir, "test.jsonl") },
  ])
})

it("rejects later foreign Claude directories during both scan and import", async () => {
  const { root, sibling, claude, scan, load, persist } = fixture()
  const mixed = claude("mixed")
  const late = claude("late")
  const first = { cwd: root, type: "user", content: "Start" }
  writeFileSync(
    mixed.locator,
    lines(first, { cwd: sibling, type: "assistant", content: "private" }),
  )
  writeFileSync(
    late.locator,
    lines(first, ...Array(17).fill({ data: "x".repeat(1000000) }), {
      cwd: sibling,
      isMeta: true,
    }),
  )
  const oversized = claude("oversized")
  writeFileSync(
    oversized.locator,
    lines(first, { cwd: sibling, data: "x".repeat(1100000) }),
  )
  expect((await scan()).sessions).toEqual([])
  expect(await load(mixed, late, oversized)).toMatchObject({
    failed: [
      { locator: mixed.locator },
      { locator: late.locator },
      { locator: oversized.locator },
    ],
  })
  expect(persist).not.toHaveBeenCalled()
})

it("passes the most specific worktree ID for roots and descendants", async () => {
  const { tree, nested, claude, load, persist } = fixture()
  await load(claude("root", tree), claude("descendant", join(nested, "src")))
  expect(persist.mock.calls).toMatchObject([
    [{ worktreeId: "tree", repoPath: tree }],
    [{ worktreeId: "nested", repoPath: join(nested, "src") }],
  ])
})

it("uses live SQLite sessions after lost or unwritable storage", async () => {
  const { storage, load, claude, scan, persist, threads } = fixture()
  const a = claude("a"),
    b = claude("b")
  await load(a)
  storage.clear()
  vi.spyOn(storage, "set").mockImplementation(() => {
    throw new Error("disk full")
  })
  expect(await load(a, b)).toMatchObject({
    imported: [{ externalSessionId: "b" }],
    skipped: 1,
    failed: [],
  })
  expect((await scan()).sessions).toMatchObject([
    { status: "imported" },
    { status: "imported" },
  ])
  expect(await load(a, b)).toEqual({ imported: [], skipped: 2, failed: [] })
  expect(persist).toHaveBeenCalledTimes(2)
  threads.clear()
  expect((await scan()).sessions).toMatchObject([
    { status: "new" },
    { status: "new" },
  ])
})

it("continues past malformed selections and failed core imports", async () => {
  const { load, claude, persist } = fixture()
  const first = claude("one"),
    bad = claude("bad"),
    last = claude("last")
  persist.mockImplementationOnce(() => {
    throw new Error("db")
  })
  expect(await load(bad, first, { ...bad, locator: "" }, last)).toMatchObject({
    imported: [{ externalSessionId: "one" }, { externalSessionId: "last" }],
    failed: [
      { source: "claude", locator: bad.locator, reason: "import_failed" },
      { locator: "", reason: "invalid_item" },
    ],
    skipped: 0,
  })
})

const request = {
  source: "USER_EXPLICIT",
  type: "USER_INPUT",
  content:
    "Context\n<USER_REQUEST> Question\nDetails </USER_REQUEST>\nMetadata",
}
const reply = {
  source: "MODEL",
  type: "PLANNER_RESPONSE",
  content: " Answer ",
}

function transcriptPath(home: string, id: string, file = "transcript.jsonl") {
  const path = join(home, "brain", id, ".system_generated", "logs", file)
  mkdirSync(dirname(path), { recursive: true })
  return path
}

function metadata(home: string, paths: Record<string, string[]>) {
  mkdirSync(join(home, "cache"), { recursive: true })
  const conversations = Object.fromEntries(
    Object.entries(paths).map(([id, WorkspaceURIs]) => [
      id,
      { summary: { WorkspaceURIs, Title: id } },
    ]),
  )
  writeFileSync(
    join(home, "cache", "conversation_metadata.json"),
    JSON.stringify({ conversations }),
  )
}

it("imports only top-level Antigravity conversations scoped to the selected project", async () => {
  const { input, tree, sibling, scan, load, persist } = fixture()
  const [home] = input.antigravityDirs
  mkdirSync(home)
  const cwd = join(tree, "中文 space")
  mkdirSync(cwd)
  const local = pathToFileURL(cwd).href
  const foreign = pathToFileURL(sibling).href
  const db = new DatabaseSync(join(home, "conversation_summaries.db"))
  try {
    db.exec(`CREATE TABLE conversation_summaries (
      conversation_id, title, last_modified_time, workspace_uris,
      parent_conversation_id, non_top_level
    )`)
    const add = db.prepare(`INSERT INTO conversation_summaries VALUES
      (?, 'Review', '2026-12-28 12:11:31.301154+00:00', ?, ?, ?)`)
    for (const [id, uris, parent, hidden] of [
      ["main", ["bad", "https://example.org", local], "", 0],
      ["child", [local], "main", 0],
      ["hidden", [local], null, 1],
      ["sibling", [foreign], null, null],
      ["mixed", [local, foreign], null, null],
      ["unknown", [], null, null],
      ["unresolved", ["bad", "https://example.org"], null, null],
    ] as const) {
      add.run(id, JSON.stringify(uris), parent, hidden)
      writeFileSync(transcriptPath(home, id), lines(request))
    }
    for (const id of ["subagent", "empty", "missing"]) {
      add.run(id, JSON.stringify([local]), null, null)
    }
  } finally {
    db.close()
  }
  writeFileSync(
    transcriptPath(home, "subagent"),
    lines(
      {
        step_index: 0,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        content: "Dispatch",
      },
      reply,
    ),
  )
  writeFileSync(
    transcriptPath(home, "empty"),
    lines({ ...reply, content: " " }),
  )
  writeFileSync(
    transcriptPath(home, "main", "transcript_full.jsonl"),
    lines(reply),
  )
  writeFileSync(
    transcriptPath(home, "main"),
    lines(
      request,
      { ...reply, type: "GENERIC", content: "x".repeat(1024 * 1024 + 1) },
      { ...reply, type: "THINKING" },
      { ...request, source: "TOOL" },
      { ...reply, source: "SYSTEM" },
      reply,
    ),
  )
  expect((await scan({ includeWorktrees: false })).sessions).toEqual([])
  const { sessions } = await scan()
  expect(sessions).toMatchObject([
    {
      source: "antigravity",
      locator: "antigravity:main",
      externalSessionId: "main",
      isWorktree: true,
      title: "Review",
      updatedAt: "2026-12-28T12:11:31.301Z",
      messageCount: 2,
    },
  ])
  expect(await load(...sessions)).toMatchObject({
    imported: [{ externalSessionId: "main" }],
    failed: [],
  })
  expect(persist.mock.calls[0][0]).toMatchObject({
    providerId: "antigravity",
    externalSessionId: "main",
    worktreeId: "tree",
    repoPath: cwd,
    messages: [
      { role: "user", body: "Question\nDetails" },
      { role: "assistant", body: "Answer" },
    ],
  })
  expect((await scan()).sessions).toMatchObject([{ status: "imported" }])
})

it("selects the newest Antigravity copy and reads cached metadata and chunks in natural order", async () => {
  const { input, root, scan, load, persist } = fixture()
  const [first, second] = input.antigravityDirs
  const uris = [pathToFileURL(root).href]
  metadata(first, { copy: uris })
  metadata(second, { copy: uris })
  writeFileSync(
    transcriptPath(first, "copy", "transcript_full.jsonl"),
    lines({
      ...request,
      created_at: "2025-01-01T00:00:00Z",
    }),
  )
  expect((await scan()).sessions).toMatchObject([
    { title: "copy", messageCount: 1 },
  ])
  const chunk = (n: number) =>
    transcriptPath(second, "copy", `chunks/transcript/${n}.jsonl`)
  writeFileSync(
    chunk(10),
    lines({ ...reply, created_at: "2026-01-01T00:00:00Z" }),
  )
  writeFileSync(
    chunk(2),
    lines({
      source: "USER",
      type: "REQUEST",
      content: " Start ",
      created_at: "2025-12-31T23:59:00Z",
    }),
  )
  const { sessions } = await scan()
  expect(sessions).toMatchObject([
    {
      externalSessionId: "copy",
      messageCount: 2,
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
  ])
  await load(...sessions)
  expect(persist.mock.calls[0][0].messages).toEqual([
    { role: "user", body: "Start" },
    { role: "assistant", body: "Answer" },
  ])
})

it("rechecks Antigravity identity, workspace URIs and transcript containment on import", async () => {
  const { input, root, sibling, scan, load, persist } = fixture()
  const [home] = input.antigravityDirs
  const uris = [pathToFileURL(root).href]
  metadata(home, { main: uris, link: uris, redirect: uris, "../escape": uris })
  writeFileSync(transcriptPath(home, "main"), lines(request))
  writeFileSync(transcriptPath(home, "../escape"), lines(request))
  symlinkSync(transcriptPath(home, "../escape"), transcriptPath(home, "link"))
  symlinkSync(join(home, "escape"), join(home, "brain", "redirect"), "junction")
  const { sessions } = await scan()
  expect(sessions).toMatchObject([{ locator: "antigravity:main" }])
  for (const id of ["link", "redirect", "../escape", "bad\\id", "bad\0id"]) {
    const locator = `antigravity:${id}`
    expect(await load({ source: "antigravity", locator })).toMatchObject({
      failed: [{ locator }],
    })
  }
  expect(
    await load({ ...sessions[0], externalSessionId: "other" }),
  ).toMatchObject({ failed: [{ locator: "antigravity:main" }] })
  metadata(home, { main: [...uris, pathToFileURL(sibling).href] })
  expect(await load(...sessions)).toMatchObject({
    failed: [{ locator: "antigravity:main" }],
  })
  expect(persist).not.toHaveBeenCalled()
})

it("tolerates missing and corrupt Antigravity metadata without creating databases", async () => {
  const { input, scan } = fixture()
  const [home] = input.antigravityDirs
  expect((await scan()).sessions).toEqual([])
  mkdirSync(join(home, "cache"), { recursive: true })
  writeFileSync(join(home, "cache", "conversation_metadata.json"), "{bad")
  expect((await scan()).sessions).toEqual([])
  writeFileSync(join(home, "conversation_summaries.db"), "bad", { flag: "wx" })
  expect((await scan()).sessions).toEqual([])
})

it("uses the first request line for untitled Antigravity full transcript chunks", async () => {
  const { input, root, scan } = fixture()
  const [home] = input.antigravityDirs
  mkdirSync(join(home, "cache"), { recursive: true })
  writeFileSync(
    join(home, "cache", "conversation_metadata.json"),
    JSON.stringify({
      conversations: {
        untitled: {
          summary: { WorkspaceURIs: [pathToFileURL(root).href], Title: " " },
        },
      },
    }),
  )
  writeFileSync(
    transcriptPath(home, "untitled", "chunks/transcript_full/1.jsonl"),
    lines({ ...request, content: `${"x".repeat(105)}\nDetails` }),
  )
  const { sessions } = await scan({
    antigravityDirs: undefined,
    antigravityDir: home,
  })
  expect(sessions).toMatchObject([{ title: "x".repeat(100), messageCount: 1 }])
})

it("reports per-provider availability and malformed transcript coverage", async () => {
  const { scan, claude, input } = fixture()
  claude("recoverable")
  mkdirSync(input.codexDir, { recursive: true })
  await expect(scan()).resolves.toMatchObject({
    providers: [
      { source: "claude", status: "partial", skippedCount: 1 },
      { source: "codex", status: "ok", skippedCount: 0 },
      { source: "opencode", status: "unavailable" },
      { source: "antigravity", status: "unavailable" },
    ],
    sessions: [{ coverage: { status: "partial", skippedCount: 1 } }],
  })
})
