import type { BrowserWindow } from "electron"

export async function requestProfileMigration(
  _window: BrowserWindow,
  _partition: string,
  _siteHost?: string,
) {
  return { status: "unsupported" } as const
}
