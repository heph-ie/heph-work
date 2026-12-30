import type { PermissionPolicy } from "@heph/protocol"
import { useEffect, useState } from "react"
import { useApp } from "../app-context.js"

export interface EnginePreset {
  defaultModel?: string | null
  defaultConfigOptions?: Record<string, string>
  permissionPolicy?: PermissionPolicy
  id: string
  label?: string
  available: boolean
  enabled?: boolean
}

export function useEnginePresets(installedOnly = true, enabled = true) {
  const { client } = useApp()
  const generation = client.endpointGeneration
  const [presets, setPresets] = useState<EnginePreset[]>([])
  useEffect(() => {
    if (!enabled) return
    let active = true
    setPresets([])
    void client
      .call<EnginePreset[]>("acp.probePresets")
      .then((results) => {
        if (active && generation === client.endpointGeneration)
          setPresets(
            results.filter(
              (p) => !installedOnly || (p.available && p.enabled !== false),
            ),
          )
      })
      .catch(() => {})
    return () => {
      active = false
    }
  }, [client, generation, installedOnly, enabled])
  return presets
}
