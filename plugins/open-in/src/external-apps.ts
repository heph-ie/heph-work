import { execFile } from "node:child_process"
import { accessSync, constants, existsSync, statSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"
import { z } from "zod"

export const externalApp = z.enum([
  "finder",
  "terminal",
  "zed",
  "vscode",
  "cursor",
])
type App = z.infer<typeof externalApp>
export type Launcher = (app: App, target: string) => Promise<void>
const mac = process.platform === "darwin"
const windows = process.platform === "win32"
const labels = {
  finder: mac ? "Finder" : windows ? "Explorer" : "Files",
  terminal: "Terminal",
  zed: "Zed",
  vscode: "Visual Studio Code",
  cursor: "Cursor",
}
const commands = {
  finder: windows ? ["explorer"] : ["xdg-open"],
  terminal: windows
    ? ["wt"]
    : ["x-terminal-emulator", "gnome-terminal", "xterm"],
  zed: ["zed"],
  vscode: ["code"],
  cursor: ["cursor"],
}

function detect(app: App) {
  if (mac) {
    const bundle = [
      "/System/Library/CoreServices",
      "/System/Applications/Utilities",
      "/Applications",
      path.join(homedir(), "Applications"),
    ]
      .map((dir) => path.join(dir, `${labels[app]}.app`))
      .find(existsSync)
    if (bundle) return { command: "/usr/bin/open", args: ["-a", bundle] }
  }
  const dirs = (process.env.PATH ?? "")
    .split(path.delimiter)
    .filter((dir) => path.isAbsolute(dir))
  if (windows) {
    const folder = {
      vscode: "Microsoft VS Code",
      cursor: "cursor",
      zed: "Zed",
      finder: "",
      terminal: "",
    }[app]
    if (folder)
      for (const base of [
        process.env.LOCALAPPDATA &&
          path.join(process.env.LOCALAPPDATA, "Programs"),
        process.env.ProgramFiles,
      ])
        if (base) dirs.push(path.join(base, folder))
  }
  for (const name of commands[app])
    for (const dir of dirs) {
      const command = path.join(dir, name + (windows ? ".exe" : ""))
      try {
        accessSync(command, constants.X_OK)
        if (statSync(command).isFile()) return { command, args: [] }
      } catch {
        /* Continue searching PATH. */
      }
    }
}

export function listExternalApps() {
  return externalApp.options.map((id) => ({
    id,
    label: id === "vscode" ? "VS Code" : labels[id],
    available: !!detect(id),
  }))
}

export const launchExternal: Launcher = async (app, target) => {
  const found = detect(app)
  if (!found) throw new Error("Application unavailable")
  const directory = statSync(target).isDirectory()
  const cwd = directory ? target : path.dirname(target)
  const args = [...found.args]
  if (app === "terminal") {
    if (mac) args.push(cwd)
    else if (windows) args.push("-d", cwd)
    else if (path.basename(found.command) === "gnome-terminal")
      args.push("--working-directory", cwd)
  } else if (app === "finder" && !directory) {
    if (mac) args.push("-R", target)
    else args.push(cwd)
  } else args.push(target)
  await new Promise<void>((resolve, reject) => {
    const child = execFile(found.command, args, {
      cwd: app === "terminal" ? cwd : undefined,
      shell: false,
    })
    child.once("error", reject)
    child.once("spawn", () => {
      child.unref()
      resolve()
    })
  })
}
