import { readFileSync, realpathSync, statSync } from "node:fs"
import path from "node:path"
import {
  type HostPluginInfo,
  initialPluginHealth,
  isPureTheme,
  readNativeManifest,
} from "@heph/kernel"
import {
  HephThemeFileSchema,
  type ResolvedPluginTheme,
} from "@heph/plugin-sdk/schema"

function themeError(info: HostPluginInfo, error: unknown) {
  info.status = "error"
  info.error = String(error)
  info.health = { ...info.health, host: "failed", error: info.error }
}

// Only mutate the request's snapshot. Fixing a file clears its error on the next read.
export function loadPluginMetadataAndThemes(
  info: HostPluginInfo,
  pendingRestart: boolean,
  themes: ResolvedPluginTheme[],
) {
  if (!info.dir || info.id.startsWith("@core/")) return pendingRestart
  try {
    const manifest = readNativeManifest(info.dir)
    if (manifest.id !== info.id) throw new Error("Invalid plugin manifest id")
    const { name, nameZh, description, descriptionZh, kind, author, homepage } =
      manifest
    Object.assign(info, {
      name,
      nameZh,
      description,
      descriptionZh,
      kind,
      author,
      homepage,
    })
    info.version ??= manifest.version
    if (isPureTheme(manifest)) {
      pendingRestart = false
      info.status = info.enabled ? "active" : "disabled"
      delete info.error
      info.health = {
        ...initialPluginHealth(),
        hostOnly: true,
        host: info.enabled ? "active" : "pending",
      }
    }
    if (!info.enabled || info.status !== "active" || !manifest.themes)
      return pendingRestart
    const root = realpathSync(info.dir)
    const contributions = [...info.health.contributions]
    for (const { path: relative, ...declaration } of manifest.themes) {
      try {
        const file = realpathSync(path.resolve(root, relative))
        if (!file.startsWith(root + path.sep) || !file.endsWith(".json"))
          throw new Error("Invalid theme path")
        const stat = statSync(file)
        if (!stat.isFile() || stat.size > 128 * 1024)
          throw new Error("Invalid theme file or size exceeds 128 KB")
        const data = HephThemeFileSchema.parse(
          JSON.parse(readFileSync(file, "utf8")),
        )
        if (
          data.id !== declaration.id ||
          data.appearance !== declaration.appearance
        )
          throw new Error("Theme does not match declaration")
        themes.push({
          pluginId: info.id,
          ...declaration,
          tokens: data.tokens,
          terminal: data.terminal,
        })
        contributions.push(`theme:${data.id}`)
      } catch (error) {
        themeError(info, error)
      }
    }
    info.health = { ...info.health, contributions }
  } catch (error) {
    if (info.enabled)
      themeError(info, `Invalid native plugin manifest: ${error}`)
  }
  return pendingRestart
}
