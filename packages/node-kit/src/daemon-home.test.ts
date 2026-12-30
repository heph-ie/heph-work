import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { describe, expect, it } from "vitest"
import { resolveDaemonHomeDir } from "./index.js"

describe("resolveDaemonHomeDir", () => {
  it.each([undefined, "", "  \t "])(
    "uses ~/.heph for an absent or blank HEPH_HOME (%j)",
    (HEPH_HOME) => {
      expect(resolveDaemonHomeDir({ HEPH_HOME })).toBe(join(homedir(), ".heph"))
    },
  )

  it.each(["custom home", join(homedir(), "custom home")])(
    "trims and resolves %s without losing interior spaces",
    (dir) => {
      expect(resolveDaemonHomeDir({ HEPH_HOME: `  ${dir} \t` })).toBe(
        resolve(dir),
      )
    },
  )
})
