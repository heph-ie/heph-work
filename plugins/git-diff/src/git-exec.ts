import { execFile } from "node:child_process"
import { promisify } from "node:util"

const execFileAsync = promisify(execFile)

export interface GitResult {
  stdout: string
  stderr: string
}

export class GitError extends Error {
  constructor(
    message: string,
    readonly args: string[],
    readonly stderr: string,
    readonly stdout: string,
  ) {
    super(message)
    this.name = "GitError"
  }
}

export interface GitOptions {
  /** Extra environment (e.g. `GIT_INDEX_FILE`) merged over `process.env`. */
  env?: Record<string, string>
  timeoutMs?: number
}

/**
 * Runs `git` via `execFile` — argument arrays only, zero shell
 * interpolation (architecture Red Line #5). Large diffs and checkpoint
 * trees are accounted for by a generous `maxBuffer`.
 */
export async function runGit(
  cwd: string | undefined,
  args: string[],
  options: GitOptions = {},
): Promise<GitResult> {
  try {
    const { stdout, stderr } = await execFileAsync("git", args, {
      cwd,
      timeout: options.timeoutMs ?? 120_000,
      maxBuffer: 64 * 1024 * 1024,
      env: options.env ? { ...process.env, ...options.env } : process.env,
    })
    return { stdout, stderr }
  } catch (err) {
    const failure = err as NodeJS.ErrnoException & {
      stderr?: string
      stdout?: string
    }
    const detail = failure.stderr?.trim() || failure.message
    throw new GitError(
      `git ${args.join(" ")} failed: ${detail}`,
      args,
      failure.stderr ?? "",
      failure.stdout ?? "",
    )
  }
}
