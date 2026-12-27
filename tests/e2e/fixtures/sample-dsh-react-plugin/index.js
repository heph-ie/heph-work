import assert from "node:assert/strict"

const id = "sample-dsh-react-plugin"

export const inject = [
  "settings",
  "commands",
  "skills",
  "tools",
  "mcpManager",
  "loader",
  "actionCards",
  "webServer",
]

export function apply(ctx) {
  // The read-only loader exposes detached snapshots, not live plugin records.
  const entry = ctx.loader.entries().find((item) => item.id === id)
  assert.ok(entry)
  const enabled = entry.enabled
  Reflect.set(entry, "enabled", !enabled)
  assert.equal(ctx.loader.get(id).enabled, enabled)

  for (const method of [
    "install",
    "remove",
    "enable",
    "disable",
    "restart",
    "writePatch",
  ]) {
    assert.throws(() => ctx.loader[method](id), /Read-only loader/)
  }

  ctx.settings.configure(id, { prefix: "Hi" })
  ctx.settings.set(id, { prefix: "Hello" })
  ctx.skills.registerProvider({ resolve: () => ["hello-dsh"] })
  ctx.tools.register({
    name: "sample-greeting",
    readonly: true,
    handler: (name) => `${ctx.settings.get(id).prefix}, ${name}!`,
  })
  ctx.mcpManager.registerServer({ id, command: "node", args: ["--version"] })
  assert.ok(ctx.mcpManager.listServers().some((server) => server.id === id))

  ctx.commands.register({
    name: "hello-dsh",
    description: "Greet someone",
    async handler({ args }) {
      const greeting = await ctx.tools.invoke("sample-greeting", args, {
        readonly: true,
        capabilities: { tools: true },
      })
      return {
        ok: true,
        text: "Greeting ready",
        card: { kind: "command", name: "hello-dsh", payload: { greeting } },
      }
    },
  })

  ctx.webServer.register({
    kind: "exact",
    path: "/sample-dsh/approve",
    async handler(req, res) {
      if (req.method !== "POST") return res.writeHead(405).end()
      let body = ""
      for await (const chunk of req) {
        body += chunk
        if (body.length > 4096) return res.writeHead(413).end()
      }
      const { workspaceId, threadId } = JSON.parse(body)
      const gate = ctx.actionCards.create({
        workspaceId,
        threadId,
        title: "Approve sample action",
        payload: { action: "sample" },
      })
      res.writeHead(200, { "Content-Type": "application/json" })
      res.end(JSON.stringify(gate))
    },
  })
}
