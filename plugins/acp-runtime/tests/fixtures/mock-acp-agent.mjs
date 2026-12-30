// Deterministic stdio ACP v1 agent used by @core/acp-runtime tests.
// Scenarios are selected with CLI flags so every test drives the same
// fixture:
//   --scenario default|permission|slow|background|delegate-engine|check-in|native-compact
//   --permission-intent edit|execute   (toolCall.kind for `permission`)
//   --supports-mcp true|false          (advertise mcpCapabilities)
//   --supports-load true|false         (advertise loadSession)
//   --supports-fork true|false         (advertise sessionCapabilities.fork)
//   --mcp-log <path>                   (dump session/new mcpServers JSON)
//   --prompt-log <path>                (append one JSON line per prompt text)
//   --wire-log <path>                  (session lifecycle and prompt blocks)
//   --control <path>                   (drive first logged prompt via JSONL)
//   --fork-log <path>                  (append one JSON line per session/fork)
//   --reply-note <text>                (repeatable; each adds one
//                                       agent_message_chunk before end_turn)
//   --reply-delay <ms>                 (pause after the default first chunk)
//   --delay <ms>                       (slow-scenario settle delay)
//   --ignore-cancel true|false         (ignore session/cancel notifications)
import { spawn } from "node:child_process"
import {
  appendFileSync,
  closeSync,
  existsSync,
  readdirSync,
  readFileSync,
  unwatchFile,
  watchFile,
  writeFileSync,
} from "node:fs"
import readline from "node:readline"

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 && process.argv[i + 1] !== undefined
    ? process.argv[i + 1]
    : fallback
}

const scenario = arg("scenario", "default")
const permissionIntent = arg("permission-intent", "edit")
const supportsMcp = arg("supports-mcp", "true") === "true"
const supportsFork = arg("supports-fork", "false") === "true"
const sessionLog = arg("session-log", "")
const supportsAppend = arg("supports-append", "false") === "true"
const draftLog = arg("draft-log", "")
let capabilities
let currentModeId = "write"
const mcpLog = arg("mcp-log", "")
const promptLog = arg("prompt-log", "")
const wireLog = arg("wire-log", "")
const control = arg("control", "")
const forkLog = arg("fork-log", "")
const replyNotes = process.argv.filter(
  (text, index, args) => args[index - 1] === "--reply-note" && text !== "",
)
const replyDelay = Number(arg("reply-delay", "0"))
const delay = Number(arg("delay", "2500"))
const ignoreCancel = arg("ignore-cancel", "false") === "true"
const pidLog = arg("pid-log", "")
if (pidLog) writeFileSync(pidLog, String(process.pid))
if (arg("ignore-term", "false") === "true") {
  process.on("SIGTERM", () => {})
  setInterval(() => {}, 1000)
}

const write = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`)
const respond = (id, result) => write({ jsonrpc: "2.0", id, result })
const notify = (method, params) => write({ jsonrpc: "2.0", method, params })

let nextId = 1
const pendingResponses = new Map()
function request(method, params) {
  const id = nextId++
  write({ jsonrpc: "2.0", id, method, params })
  return new Promise((resolve) => pendingResponses.set(id, resolve))
}

let collabServer
let settlePrompt = null
const sessionId = "mock-session-1"
let forkCounter = 0

let model = "premium"
let effort = "high"
const choices = (...values) => values.map((value) => ({ value, name: value }))
function configOptions() {
  return [
    {
      id: "engine",
      type: "select",
      category: "model",
      name: "Model",
      currentValue: model,
      options: choices("premium", "small", "rejected", "ignored"),
    },
    {
      id: "effort",
      type: "select",
      category:
        scenario === "unsafe" || scenario === "draft-config"
          ? "mode"
          : "thought_level",
      name: "Effort",
      currentValue: effort,
      options:
        scenario === "draft-config"
          ? choices("high", "plan")
          : model === "small"
            ? choices("low", "high", "rejected")
            : choices("high"),
    },
  ]
}

const rl = readline.createInterface({ input: process.stdin })
rl.on("line", (line) => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (msg.id !== undefined && msg.method === undefined) {
    pendingResponses.get(msg.id)?.(msg.result)
    pendingResponses.delete(msg.id)
    return
  }
  if (
    wireLog &&
    ["session/new", "session/load", "session/prompt"].includes(msg.method)
  ) {
    const { sessionId, prompt } = msg.params
    const entry = { pid: process.pid, method: msg.method, sessionId, prompt }
    appendFileSync(wireLog, `${JSON.stringify(entry)}\n`)
  }
  if (sessionLog && ["session/new", "session/load"].includes(msg.method)) {
    const { _meta, mcpServers } = msg.params
    writeFileSync(
      sessionLog,
      JSON.stringify({
        method: msg.method,
        appendMatches:
          _meta?.antigravity?.systemPrompt?.append === "test instructions",
        hasMeta: !!_meta?.antigravity,
        servers: mcpServers.map(({ name, _meta }) => ({ name, _meta })),
      }),
    )
  }
  switch (msg.method) {
    case "initialize":
      capabilities = msg.params.clientCapabilities
      respond(msg.id, {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: arg("supports-load", "true") === "true",
          ...(supportsAppend
            ? { _meta: { antigravity: { systemPrompt: { append: true } } } }
            : {}),
          promptCapabilities: {
            image: true,
            audio: false,
            embeddedContext: true,
          },
          ...(supportsMcp
            ? { mcpCapabilities: { http: true, sse: false } }
            : {}),
          ...(supportsFork ? { sessionCapabilities: { fork: {} } } : {}),
        },
        authMethods: [],
      })
      break
    case "session/new":
      if (scenario === "delegate-engine" || scenario === "check-in")
        collabServer = msg.params.mcpServers.find(
          (s) => s.name === "heph-collab",
        )
      if (mcpLog) {
        if ("HEPH_TOKEN" in process.env)
          throw new Error("inherited daemon token")
        writeFileSync(mcpLog, JSON.stringify(msg.params?.mcpServers ?? []))
      }
      if (draftLog) {
        respond(msg.id, {
          sessionId,
          modes: {
            currentModeId,
            availableModes: [
              { id: "read-only", name: "Read only" },
              { id: "write", name: "Write" },
            ],
          },
        })
      } else if (
        scenario === "config" ||
        scenario === "unsafe" ||
        scenario === "draft-config"
      ) {
        respond(msg.id, { sessionId, configOptions: configOptions() })
      } else if (scenario === "legacy") {
        respond(msg.id, {
          sessionId,
          models: {
            currentModelId: model,
            availableModels: [
              { modelId: "small", name: "Small" },
              { modelId: "ignored", name: "Ignored" },
            ],
          },
        })
      } else respond(msg.id, { sessionId })
      break
    case "session/set_mode":
      currentModeId = msg.params.modeId
      respond(msg.id, {})
      break
    case "session/set_model":
      if (msg.params.modelId === "ignored") {
        respond(msg.id, { currentModelId: model })
        break
      }
      model = msg.params.modelId
      respond(msg.id, {})
      break
    case "session/set_config_option":
      if (arg("empty-config-reply", "false") === "true") {
        respond(msg.id, {})
        break
      }
      if (msg.params.value === "rejected") {
        write({
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32000, message: "not entitled" },
        })
        break
      }
      if (msg.params.configId === "engine" && msg.params.value !== "ignored")
        model = msg.params.value
      if (msg.params.configId === "effort") effort = msg.params.value
      respond(msg.id, { configOptions: configOptions() })
      break
    case "session/load":
      respond(msg.id, { sessionId })
      break
    case "session/fork": {
      if (forkLog) {
        appendFileSync(forkLog, `${JSON.stringify(msg.params ?? {})}\n`)
      }
      // fork-error scenario: capability advertised, runtime failure —
      // the client must fall back to the Logical Fork.
      if (scenario === "fork-error") {
        write({
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32000, message: "fork unavailable" },
        })
        break
      }
      forkCounter += 1
      respond(msg.id, { sessionId: `mock-session-fork-${forkCounter}` })
      break
    }
    case "session/cancel": {
      // Settle an in-flight slow prompt as cancelled unless ignored.
      if (!ignoreCancel && settlePrompt) {
        settlePrompt({ stopReason: "cancelled" })
        settlePrompt = null
      }
      break
    }
    case "session/prompt": {
      if (draftLog) {
        writeFileSync(
          draftLog,
          JSON.stringify({
            cwd: process.cwd(),
            entries: readdirSync("."),
            capabilities,
            currentModeId,
            model,
          }),
        )
        notify("session/update", {
          sessionId,
          update: {
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: "private" },
          },
        })
      }
      const first = control && promptLog && !existsSync(promptLog)
      if (promptLog) {
        const text = (msg.params?.prompt ?? [])
          .map((block) =>
            typeof block === "string"
              ? block
              : (block?.text ?? JSON.stringify(block)),
          )
          .join("\n")
        appendFileSync(promptLog, `${JSON.stringify(text)}\n`)
      }
      const turn = first ? controlledPrompt(msg) : runScenario(msg)
      turn.then((result) => {
        for (const replyNote of replyNotes) {
          notify("session/update", {
            sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: replyNote },
            },
          })
        }
        respond(msg.id, result)
      })
      break
    }
    default:
      if (msg.id !== undefined) respond(msg.id, {})
  }
})

// Keep the real transport and cancellation path live while the browser
// decides when to emit the next batch. Read once on entry in case the test
// already wrote a command before the watcher was installed.
function controlledPrompt(msg) {
  return new Promise((resolve) => {
    let consumed = 0
    function finish(result) {
      unwatchFile(control, readUpdates)
      settlePrompt = null
      resolve(result)
    }
    function readUpdates() {
      const lines = readFileSync(control, "utf8").split("\n")
      while (consumed < lines.length - 1) {
        const {
          update,
          permission,
          finish: done,
        } = JSON.parse(lines[consumed++])
        if (update) notify("session/update", { sessionId, update })
        else if (permission || done) {
          finish(
            permission
              ? runScenario(msg, "permission")
              : { stopReason: "end_turn" },
          )
          return
        } else throw new Error("Unknown ACP fixture command")
      }
    }
    settlePrompt = finish
    notify("session/update", {
      sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "working" },
      },
    })
    watchFile(control, { interval: 20, persistent: false }, readUpdates)
    readUpdates()
  })
}

// Simulate only the model's choice. Use the actual session-scoped stdio MCP
// bridge and derive the target from the Lead's prompt, never the test input.
async function callCollabTools(server, calls) {
  const bridge = spawn(server.command, server.args, {
    env: Object.fromEntries(server.env.map(({ name, value }) => [name, value])),
    stdio: ["pipe", "pipe", "inherit"],
    timeout: 15000,
  })
  const send = (message) =>
    bridge.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`)
  try {
    send({
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "fixture", version: "1" },
      },
    })
    for await (const line of readline.createInterface({
      input: bridge.stdout,
    })) {
      const { id, result, error } = JSON.parse(line)
      if (error || result?.isError) {
        throw new Error(
          `Collab MCP call failed: ${JSON.stringify(error ?? result.content)}`,
        )
      }
      if (id === undefined) continue
      if (id === 1) send({ method: "notifications/initialized" })
      if (id > calls.length) return
      send({ id: id + 1, method: "tools/call", params: calls[id - 1] })
    }
    throw new Error("Bridge closed before completing MCP calls")
  } finally {
    bridge.stdin.end()
  }
}

async function runScenario(msg, selected = scenario) {
  switch (selected) {
    case "native-compact": {
      const compact = msg.params.prompt[0]?.text === "/compact"
      if (!compact)
        notify("session/update", {
          sessionId,
          update: {
            sessionUpdate: "available_commands_update",
            availableCommands: [
              {
                name: "compact",
                description: "Compress this session",
                input: { hint: "Optional focus" },
              },
            ],
          },
        })
      notify("session/update", {
        sessionId,
        update: {
          sessionUpdate: "usage_update",
          size: 100000,
          used: compact ? 11400 : 42100,
        },
      })
      if (compact) return { stopReason: "end_turn" }
      return runScenario(msg, "default")
    }
    case "check-in": {
      const prompt = msg.params.prompt.map((block) => block.text).join("\n")
      if (prompt.includes("checkInRunId")) {
        const project = /^(?:Default project|Project target): (\{.*\})$/m.exec(
          prompt,
        )
        await callCollabTools(
          collabServer,
          ["README", "CHANGELOG"].map((file) => ({
            name: "bot_suggest",
            arguments: {
              title: `Review ${file}`,
              why: "The next release needs updated documentation.",
              ask: `Check ${file} for missing release instructions.`,
              targetWorkspaceId: project
                ? JSON.parse(project[1]).targetWorkspaceId
                : undefined,
            },
          })),
        )
      }
      return runScenario(msg, "default")
    }
    case "delegate-engine": {
      const prompt = msg.params.prompt.map((block) => block.text).join("\n")
      const match = /^- delegate_task (\{"targetEngine":"[^"]+"\})/m.exec(
        prompt,
      )
      const worker = /^Preferred Work Agent: (\{.*\})$/m.exec(prompt)
      const project = /^Project target: (\{.*\})$/m.exec(prompt)
      const workspace = project && JSON.parse(project[1])
      const target = match ?? (project && worker)
      if (target && collabServer) {
        const server = collabServer
        collabServer = undefined
        await callCollabTools(server, [
          {
            name: "delegate_task",
            arguments: {
              targetEngine: JSON.parse(target[1]).targetEngine,
              targetWorkspaceId:
                workspace?.name && workspace.rootPath
                  ? workspace.targetWorkspaceId
                  : undefined,
              task: "Review README",
              isolation: "worktree",
              mode: "async",
            },
          },
        ])
      }
      return runScenario(msg, "default")
    }
    case "config":
    case "draft-config":
    case "legacy":
      if (arg("hold-config", "false") === "true" && model === "premium") {
        const update = (update) =>
          notify("session/update", { sessionId, update })
        update({
          sessionUpdate: "tool_call",
          toolCallId: "config-watcher",
          title: "Configuration watcher",
          status: "in_progress",
          _meta: { background: true },
        })
        setTimeout(() => {
          model = "small"
          update({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "stale background message" },
          })
          update({
            sessionUpdate: "config_option_update",
            configOptions: configOptions(),
          })
          update({
            sessionUpdate: "current_mode_update",
            currentModeId: "plan",
          })
          update({
            sessionUpdate: "available_commands_update",
            availableCommands: [{ name: "inspect", description: "Inspect" }],
          })
          update({
            sessionUpdate: "tool_call_update",
            toolCallId: "config-watcher",
            status: "completed",
          })
        }, 50)
      }
      notify("session/update", {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: `${model} ${effort}` },
        },
      })
      return { stopReason: "end_turn" }
    case "permission": {
      const always = arg("always-only", "false") === "true"
      const outcome = await request("session/request_permission", {
        sessionId,
        options: always
          ? [
              { optionId: "yes", name: "Always allow", kind: "allow_always" },
              { optionId: "no", name: "Always reject", kind: "reject_always" },
            ]
          : [
              { optionId: "allow", name: "Allow", kind: "allow_once" },
              { optionId: "reject", name: "Reject", kind: "reject_once" },
            ],
        toolCall: {
          toolCallId: "tc_perm_1",
          title: `Perform ${permissionIntent}`,
          kind: permissionIntent,
          ...(permissionIntent === "other" && {
            _meta: { mcpServer: { name: "heph-collab" } },
          }),
        },
      })
      const inner = outcome?.outcome
      const picked =
        inner && inner.outcome === "selected" ? inner.optionId : "cancelled"
      notify("session/update", {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: `permission:${picked}` },
        },
      })
      return { stopReason: "end_turn" }
    }
    case "slow": {
      notify("session/update", {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "working" },
        },
      })
      return await new Promise((resolve) => {
        settlePrompt = resolve
        setTimeout(() => {
          if (settlePrompt === resolve) {
            settlePrompt = null
            resolve({ stopReason: "end_turn" })
          }
        }, delay)
      })
    }
    case "crash": {
      notify("session/update", {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "about to die" },
        },
      })
      // Die mid-turn without settling session/prompt: the wire dies and
      // the client must reject cleanly instead of hanging or crashing.
      process.exit(3)
      return { stopReason: "end_turn" }
    }
    case "background-after-cancel":
    case "background-wire-loss":
    case "background-done":
    case "background": {
      if (scenario === "background-after-cancel") {
        await new Promise((resolve) => {
          settlePrompt = resolve
          notify("session/update", {
            sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "working" },
            },
          })
        })
      }
      if (scenario === "background-wire-loss")
        setTimeout(() => closeSync(1), 100)
      if (scenario === "background-done") {
        setTimeout(
          () =>
            notify("session/update", {
              sessionId,
              update: {
                sessionUpdate: "tool_call_update",
                toolCallId: "tc_bg_1",
                status: "completed",
              },
            }),
          100,
        )
      }
      notify("session/update", {
        sessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc_bg_1",
          title: "Background watcher",
          kind: "search",
          status: "in_progress",
          _meta: { background: true },
        },
      })
      notify("session/update", {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "spawned background work" },
        },
      })
      return { stopReason: "end_turn" }
    }
    default: {
      const blocks = msg.params?.prompt ?? []
      const image = blocks.find((b) => b.type === "image")
      const imageNote = image
        ? ` image:${image.mimeType}:${String(image.data ?? "").length}`
        : ""
      const mcpNote = msg.params?.mcpServers?.length
        ? ` mcp:${msg.params.mcpServers.length}`
        : ""
      notify("session/update", {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: {
            type: "text",
            text: `hello from mock${imageNote}${mcpNote}`,
          },
        },
      })
      if (replyDelay > 0)
        await new Promise((resolve) => setTimeout(resolve, replyDelay))
      return { stopReason: "end_turn" }
    }
  }
}
