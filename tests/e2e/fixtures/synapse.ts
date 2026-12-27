import { execFile } from "node:child_process"
import { existsSync } from "node:fs"
import path from "node:path"
import { promisify } from "node:util"
import { REPO_ROOT } from "./daemon-harness.js"

const run = promisify(execFile)
const SYNAPSE_REF = process.env.SYNAPSE_REF ?? "v0.5.13"
const SYNAPSE_CACHE = path.join(REPO_ROOT, "tests/e2e/.cache/dsh-synapse")

export async function ensureSynapse(): Promise<string> {
  if (existsSync(path.join(SYNAPSE_CACHE, "package.json"))) {
    return SYNAPSE_CACHE
  }
  await run(
    "git",
    [
      "clone",
      "--depth",
      "1",
      "--branch",
      SYNAPSE_REF,
      "https://github.com/liangmianya/dsh-synapse.git",
      SYNAPSE_CACHE,
    ],
    {
      cwd: path.join(REPO_ROOT, "tests/e2e"),
    },
  )
  return SYNAPSE_CACHE
}
