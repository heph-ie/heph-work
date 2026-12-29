#!/usr/bin/env node
import { realpathSync } from "node:fs"
import type { Readable } from "node:stream"
import { pathToFileURL } from "node:url"
import { parseArgs } from "node:util"
import {
  AutomationIsolationSchema,
  WorkTodoPrioritySchema,
} from "@heph/protocol"
import { DaemonClient, discoverConnection } from "./client-connection.js"
import {
  createTodo,
  resolveWorkspace,
  status,
  workspaces,
} from "./heph-actions.js"
import { runPrompt } from "./heph-run.js"
import { serveOutsideMcp } from "./outside-mcp.js"

const usage = `Usage: heph [--home DIR] [--url URL] [--token TOKEN] COMMAND [--json]
  status
  workspaces
  run [-w WORKSPACE] [-a AGENT] [-t THREAD] [--worktree] [--timeout SEC] [-p PROMPT]
  automations list [-w WORKSPACE]
  automations run|enable|disable|runs ID [-w WORKSPACE]
  todos list [-w WORKSPACE]
  todos add --title TITLE [-p PROMPT] [--priority low|normal|high]
            [--isolation worktree|shared] [-w WORKSPACE] [-a AGENT]
  todos run ID [-w WORKSPACE]
  mcp                         Serve MCP over stdin/stdout

Use --workspace (-w) with an ID, name or path. Run accepts piped input
with or without --prompt (-p). Run --json emits one JSON record per line.
Connection defaults come from HEPH_URL, HEPH_TOKEN and HEPH_HOME (~/.heph).
`
interface Output {
  write(text: string): unknown
}
interface IO {
  stdin: Readable & { isTTY?: boolean }
  stdout: Output
  stderr: Output
}
const string = { type: "string" } as const
const boolean = { type: "boolean" } as const
function parse(argv: string[]) {
  return parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      home: string,
      url: string,
      token: string,
      json: boolean,
      help: { ...boolean, short: "h" },
      workspace: { ...string, short: "w" },
      agent: { ...string, short: "a" },
      thread: { ...string, short: "t" },
      prompt: { ...string, short: "p" },
      worktree: boolean,
      timeout: string,
      title: string,
      priority: string,
      isolation: string,
    },
  })
}

async function taskCommand(
  client: DaemonClient,
  {
    positionals: [group, action, id, extra],
    values: v,
  }: ReturnType<typeof parse>,
) {
  const todo = group === "todos"
  if (extra !== undefined) throw new Error(usage)
  if (action === "add" && todo && !id) {
    if (!v.title?.trim()) throw new Error("Provide --title")
    return createTodo(client, {
      workspace: v.workspace,
      agent: v.agent,
      title: v.title,
      prompt: v.prompt,
      priority: WorkTodoPrioritySchema.optional().parse(v.priority),
      isolation: AutomationIsolationSchema.optional().parse(v.isolation),
    })
  }
  const workspaceId =
    v.workspace === undefined
      ? undefined
      : (await resolveWorkspace(client, v.workspace)).id
  if (action === "list" && !id)
    return client.rpc(`${group}.list`, { workspaceId })
  if (
    !id ||
    !(todo ? ["run"] : ["run", "enable", "disable", "runs"]).includes(action)
  )
    throw new Error(usage)
  if (workspaceId) {
    const rows = await client.rpc<{ id: string }[]>(`${group}.list`, {
      workspaceId,
    })
    if (!rows.some((row) => row.id === id))
      throw new Error("ID not found in workspace")
  }
  if (action === "runs")
    return client.rpc("automations.listRuns", { automationId: id })
  if (action === "run")
    return client.rpc(todo ? "todos.start" : "automations.runNow", { id })
  return client.rpc("automations.update", {
    id,
    patch: { enabled: action === "enable" },
  })
}

export async function runHephCli(
  argv: string[],
  io: IO = process,
): Promise<number> {
  let client: DaemonClient | undefined
  try {
    let args: ReturnType<typeof parse>
    try {
      args = parse(argv)
    } catch {
      throw new Error("Invalid options. See heph --help.")
    }
    const {
      values: v,
      positionals: [command, action],
    } = args
    if (!command || command === "help" || v.help) {
      io.stdout.write(usage)
      return 0
    }
    const tasks = command === "todos" || command === "automations"
    if (
      !tasks &&
      (action !== undefined ||
        !["status", "workspaces", "mcp", "run"].includes(command))
    )
      throw new Error(usage)
    const daemon = new DaemonClient(await discoverConnection(v))
    client = daemon
    const output = (stream: Output) => ({
      write: (s: string) => stream.write(daemon.redact(s)),
    })
    const stdout = output(io.stdout)
    switch (command) {
      case "mcp":
        await serveOutsideMcp(daemon, io.stdin, io.stdout)
        break
      case "run": {
        let input = ""
        if (!io.stdin.isTTY) {
          io.stdin.setEncoding("utf8")
          for await (const chunk of io.stdin) input += chunk
        }
        const prompt = [v.prompt, input]
          .filter((part) => part?.trim())
          .join("\n\n")
        if (!prompt)
          throw new Error("Provide --prompt or pipe input to heph run")
        return await runPrompt(
          daemon,
          { ...v, prompt },
          { stdout, stderr: output(io.stderr) },
        )
      }
      case "status": {
        const s = await status(daemon)
        stdout.write(
          v.json
            ? `${JSON.stringify(s)}\n`
            : `Daemon: ${(s.health as { status: string }).status}  ${s.url}\nWorkspaces: ${s.workspaces}\nActive turns: ${s.activeTurns}\nNeeds you: ${s.pendingGates}\n`,
        )
        break
      }
      case "workspaces": {
        const rows = (await workspaces(daemon)).map(
          ({ id, name, rootPath }) => ({ id, name, rootPath }),
        )
        if (v.json) stdout.write(`${JSON.stringify(rows)}\n`)
        else
          for (const row of rows)
            stdout.write(`${row.id}\t${row.name}\t${row.rootPath}\n`)
        break
      }
      default: {
        const result = await taskCommand(daemon, args)
        stdout.write(
          `${JSON.stringify(result, null, v.json ? undefined : 2)}\n`,
        )
        if (
          action === "run" &&
          (result as { status?: string })?.status === "failed"
        )
          return 1
      }
    }
    return 0
  } catch (error) {
    const message = error instanceof Error ? error.message : "Command failed"
    io.stderr.write(`${client?.redact(message) ?? message}\n`)
    return 1
  }
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href
) {
  process.exitCode = await runHephCli(process.argv.slice(2))
}
