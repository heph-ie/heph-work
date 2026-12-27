import { lstatSync, readFileSync } from "node:fs"
import path from "node:path"
import {
  type HephPluginManifest,
  HephPluginManifestSchema,
} from "@heph/plugin-sdk/schema"

export function parseNativeManifest(value: unknown): HephPluginManifest {
  // Editor metadata in the documented JSON format isn't part of the runtime contract.
  if (value && typeof value === "object" && "$schema" in value) {
    const { $schema, ...manifest } = value
    return HephPluginManifestSchema.parse(manifest)
  }
  return HephPluginManifestSchema.parse(value)
}

export function readNativeManifest(dir: string): HephPluginManifest {
  const file = path.join(dir, "heph-plugin.json")
  const standalone = lstatSync(file, { throwIfNoEntry: false })
  const source = standalone ? file : path.join(dir, "package.json")
  if (!lstatSync(source, { throwIfNoEntry: false })?.isFile())
    throw new Error(
      `Missing native heph-plugin.json or package.json#heph in ${dir}`,
    )
  const json = JSON.parse(readFileSync(source, "utf8"))
  if (!standalone && !json?.heph)
    throw new Error(
      `Missing native heph-plugin.json or package.json#heph in ${dir}`,
    )
  return parseNativeManifest(standalone ? json : json.heph)
}

export function isPureTheme(manifest: HephPluginManifest): boolean {
  return manifest.kind === "theme" && !manifest.host && !manifest.client
}
