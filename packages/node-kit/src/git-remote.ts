import { fileURLToPath } from "node:url"
import { runGit } from "./git.js"

export interface GitRemoteIdentity {
  protocol: "https" | "http" | "ssh" | "file"
  host: string
  /** Preserve explicitly supplied ports, including the protocol default. */
  port: number | null
  /** Network paths match Git's credential protocol, including any .git suffix. */
  path: string
  /** For display only. Never reconstruct a transport command from this URL. */
  url: string
  hasCredentials: boolean
}

const control = /\p{Cc}/u
const scp = /^(?:([\w.+-]+)@)?(\[[\da-f:]+\]|[\w.-]+):([^:@].*)$/i

/** Parse a Git endpoint without returning userinfo, query or fragment. */
export function parseGitRemote(input: string): GitRemoteIdentity | null {
  if (
    !input ||
    control.test(input) ||
    input.startsWith("-") ||
    input.trim() !== input
  )
    return null
  try {
    if (!input.includes("://")) {
      const drive = /^[a-z]:[\\/]/i.test(input)
      const match = drive ? null : scp.exec(input)
      if (match) {
        const [, user, host, path] = match
        if (
          path.includes("@") ||
          user?.startsWith("-") ||
          /^(https?|file|ssh)$/i.test(host)
        )
          return null
        return parseGitRemote(`ssh://${host}/${path.replace(/^\//, "")}`)
      }
      // Do not interpret a malformed network URL or a remote helper as a file.
      if (!drive && /^[^/\\]*[:@]/.test(input)) return null
      return {
        protocol: "file",
        host: "",
        port: null,
        path: input,
        url: input,
        hasCredentials: false,
      }
    }

    if (input.includes("\\")) return null
    const parts = /^(https?|ssh|file):\/\/([^/?#]*)(\/[^?#]*)/i.exec(input)
    if (!parts) return null
    const [, , authority, rawPath] = parts
    const parsed = new URL(input)
    const protocol = parsed.protocol.slice(0, -1)
    const hasCredentials =
      /[?#]/.test(input) ||
      !!parsed.password ||
      (authority.includes("@") && protocol !== "ssh")
    if (protocol === "file") {
      parsed.search = parsed.hash = ""
      const path = fileURLToPath(parsed)
      if (control.test(path)) return null
      return {
        protocol,
        host: parsed.hostname,
        port: null,
        path,
        url: parsed.href,
        hasCredentials,
      }
    }
    if (protocol !== "https" && protocol !== "http" && protocol !== "ssh")
      return null

    // URL normalizes dot segments and default ports. Check the original spelling
    // so that different repository paths cannot share a credential binding.
    const endpoint = authority.slice(authority.lastIndexOf("@") + 1)
    const portText = /:(\d+)$/.exec(endpoint)?.[1]
    const port = portText ? Number(portText) : null
    const host = parsed.hostname.toLowerCase()
    if (
      !endpoint ||
      !host ||
      host.startsWith("-") ||
      endpoint.endsWith(":") ||
      endpoint.includes("%") ||
      (port !== null && (port === 0 || String(port) !== portText)) ||
      (protocol === "ssh" &&
        !/^([\w.+][\w.+-]*)?$/.test(decodeURIComponent(parsed.username)))
    )
      return null
    const path = decodeURIComponent(rawPath.slice(1))
    if (
      !path ||
      /%2f/i.test(rawPath) ||
      path.includes("\\") ||
      control.test(path) ||
      path.split("/").some((part) => part === "." || part === "..") ||
      path.includes("//") ||
      path.startsWith("/")
    )
      return null
    return {
      protocol,
      host,
      port,
      path,
      url: `${protocol}://${host}${port ? `:${port}` : ""}${parsed.pathname}`,
      hasCredentials,
    }
  } catch {
    // URL and decoding exceptions include their original, possibly secret input.
    return null
  }
}

export async function getGitRemote(cwd: string, name: string) {
  async function endpoint(push: boolean) {
    const { stdout } = await runGit(
      cwd,
      ["remote", "get-url", ...(push ? ["--push"] : []), "--all", "--", name],
      { rawMachineOutput: true },
    )
    // Multiple destinations cannot safely share a single credential lease.
    return parseGitRemote(stdout.replace(/\n$/, ""))
  }
  const [fetch, push] = await Promise.all([endpoint(false), endpoint(true)])
  return { name, fetch, push }
}

export async function listGitRemotes(cwd: string) {
  const { stdout } = await runGit(cwd, ["remote"])
  const remotes = []
  for (const name of stdout.split("\n")) {
    if (name) remotes.push(await getGitRemote(cwd, name))
  }
  return remotes
}
