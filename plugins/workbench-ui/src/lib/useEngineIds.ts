import { useEffect, useState } from "react"
import { useApp } from "../app-context.js"
import { DEFAULT_PRESET_PRIORITY } from "./project-helpers.js"

export function useEngineIds(installedOnly = true, enabled = true) {
  const { client } = useApp()
  const [ids, setIds] = useState<readonly string[]>(DEFAULT_PRESET_PRIORITY)
  useEffect(() => {
    if (!enabled) return
    let active = true
    void client
      .call<{ id: string; available: boolean; enabled?: boolean }[]>(
        "acp.probePresets",
      )
      .then((results) => {
        const next = results
          .filter((p) => !installedOnly || (p.available && p.enabled !== false))
          .map((p) => p.id)
        if (active && next.length) setIds(next)
      })
      .catch(() => {})
    return () => {
      active = false
    }
  }, [client, installedOnly, enabled])
  return ids
}
