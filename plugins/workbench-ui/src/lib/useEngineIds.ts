import { useEffect, useMemo, useState } from "react"
import { useApp } from "../app-context.js"
import { DEFAULT_PRESET_PRIORITY } from "./project-helpers.js"

interface EnginePreset {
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

export function useEngineIds(installedOnly = true, enabled = true) {
  const presets = useEnginePresets(installedOnly, enabled)
  return useMemo<readonly string[]>(
    () => (presets.length ? presets.map((p) => p.id) : DEFAULT_PRESET_PRIORITY),
    [presets],
  )
}
