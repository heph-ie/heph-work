import { lstatSync, mkdirSync, readFileSync, rmSync } from "node:fs"
import path from "node:path"
import { writeFileAtomicSync } from "@heph/node-kit/fs"
import type { PluginStorage } from "@heph/plugin-sdk/host"

function rejectLink(file: string) {
  if (lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error("Unsafe plugin storage symlink")
  }
}

export function createPluginStorage(
  homeDir: string,
  pluginId: string,
): PluginStorage {
  if (!pluginId || pluginId === "." || pluginId === "..") {
    throw new Error("Invalid plugin storage id")
  }
  // Encode scoped names without collapsing distinct ids to the same path.
  const root = path.resolve(homeDir, "plugin-data")
  const dataDir = path.join(root, encodeURIComponent(pluginId))

  function resolvePath(...segments: string[]) {
    if (
      segments.some(
        (segment) =>
          segment.includes("\0") ||
          segment.includes("\\") ||
          path.win32.parse(segment).root ||
          segment.split("/").includes(".."),
      )
    ) {
      throw new Error("Unsafe plugin storage path")
    }
    for (const dir of [root, dataDir]) {
      rejectLink(dir)
      mkdirSync(dir, { recursive: true, mode: 0o700 })
    }
    let file = dataDir
    for (const part of segments.join("/").split("/")) {
      if (!part || part === ".") continue
      file = path.join(file, part)
      rejectLink(file)
    }
    return file
  }

  function jsonFile(key: string) {
    if (!/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(key)) {
      throw new Error("Invalid plugin storage key")
    }
    return resolvePath(`${key}.json`)
  }

  return {
    get dataDir() {
      return resolvePath()
    },
    resolvePath,
    readJson<T>(key: string): T | undefined {
      const file = jsonFile(key)
      try {
        return JSON.parse(readFileSync(file, "utf8"))
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return
        throw error
      }
    },
    writeJson(key, value) {
      const file = jsonFile(key)
      writeFileAtomicSync(file, JSON.stringify(value))
    },
    delete(key) {
      rmSync(jsonFile(key), { force: true })
    },
  }
}
