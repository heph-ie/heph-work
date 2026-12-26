import { useEffect, useMemo, useRef, useState } from "react"
import { useApp } from "../app-context.js"
import { Select, type SelectOption } from "../primitives/Select.js"

interface AcpOptionValue {
  value: string
  name?: string
}

interface AcpOptionGroup {
  group?: string
  options?: AcpOptionValue[]
}

interface AcpDescribeConfigOption {
  id: string
  name?: string
  category?: string | null
  currentValue?: string
  options?: Array<AcpOptionValue | AcpOptionGroup>
}

export interface AcpDescribeOptionsResult {
  providerId: string
  available: boolean
  error?: string
  modes?: {
    availableModes?: Array<{ id: string; name?: string }>
    currentModeId?: string
  } | null
  configOptions?: AcpDescribeConfigOption[]
  models?: {
    availableModels?: Array<{ modelId: string; name?: string }>
    currentModelId?: string
  } | null
  probedAt?: string
}

export interface CliOptionsProbeSectionProps {
  providerId: string
  cwd?: string
  enabled: boolean
  modelId?: string
  thoughtLevel?: string
  onChange: (patch: { modelId?: string; thoughtLevel?: string }) => void
  testIdPrefix?: string
}

const DEFAULT_VALUE = ""
const PROBE_DEBOUNCE_MS = 250

function flattenConfigOptions(
  raw: AcpDescribeConfigOption["options"],
): Array<{ value: string; label: string }> {
  if (!Array.isArray(raw)) {
    return []
  }
  const result: Array<{ value: string; label: string }> = []
  for (const item of raw) {
    if (!item || typeof item !== "object") {
      continue
    }
    if ("options" in item && Array.isArray(item.options)) {
      for (const nested of item.options) {
        if (nested && typeof nested.value === "string") {
          result.push({
            value: nested.value,
            label: nested.name?.trim() || nested.value,
          })
        }
      }
    } else if ("value" in item && typeof item.value === "string") {
      result.push({
        value: item.value,
        label: item.name?.trim() || item.value,
      })
    }
  }
  return result
}

function isThoughtOption(opt: AcpDescribeConfigOption): boolean {
  const id = opt.id.trim().toLowerCase()
  const cat = (opt.category ?? "").trim().toLowerCase()
  return (
    cat === "thought_level" ||
    cat === "reasoning_effort" ||
    cat === "reasoning" ||
    cat === "effort" ||
    id === "thought_level" ||
    id === "reasoning_effort" ||
    id === "reasoning" ||
    id === "effort"
  )
}

function isDescribeResult(value: unknown): value is AcpDescribeOptionsResult {
  return (
    value !== null &&
    typeof value === "object" &&
    "available" in value &&
    typeof (value as { available?: unknown }).available === "boolean"
  )
}

/**
 * Reusable section that lazily probes `acp.describeOptions` only
 * when `enabled === true` (debounced 250ms with stale-response rejection),
 * rendering portal `<Select>` controls for Model and Thought / Effort.
 */
export function CliOptionsProbeSection({
  providerId,
  cwd,
  enabled,
  modelId,
  thoughtLevel,
  onChange,
  testIdPrefix = "cli-options",
}: CliOptionsProbeSectionProps) {
  const { client, t } = useApp()
  const [probed, setProbed] = useState<AcpDescribeOptionsResult | null>(null)
  const [status, setStatus] = useState<
    "idle" | "loading" | "ready" | "unavailable"
  >("idle")
  const requestCounterRef = useRef(0)
  const lastProviderKeyRef = useRef("")

  useEffect(() => {
    if (!enabled || !providerId) {
      return
    }
    const providerKey = `${providerId}\0${cwd ?? ""}`
    const providerChanged = lastProviderKeyRef.current !== providerKey
    lastProviderKeyRef.current = providerKey
    if (providerChanged) {
      setProbed(null)
    }

    const requestId = requestCounterRef.current + 1
    requestCounterRef.current = requestId
    setStatus((prev) =>
      providerChanged || prev !== "ready" ? "loading" : prev,
    )

    const timer = setTimeout(() => {
      void (async () => {
        try {
          const res = await client.call<unknown>("acp.describeOptions", {
            providerId,
            ...(cwd ? { cwd } : {}),
            ...(modelId ? { modelId } : {}),
          })
          if (requestCounterRef.current !== requestId) {
            return
          }
          if (!isDescribeResult(res) || !res.available) {
            setProbed(null)
            setStatus("unavailable")
            return
          }
          setProbed(res)
          setStatus("ready")
        } catch {
          if (requestCounterRef.current !== requestId) {
            return
          }
          setProbed(null)
          setStatus("unavailable")
        }
      })()
    }, PROBE_DEBOUNCE_MS)

    return () => {
      clearTimeout(timer)
      requestCounterRef.current += 1
    }
  }, [client, cwd, enabled, modelId, providerId])

  const modelOptions = useMemo<SelectOption<string>[]>(() => {
    const items: Array<{ value: string; label: string }> = []
    if (probed) {
      const configOpt = probed.configOptions?.find(
        (opt) => opt.category === "model" || opt.id === "model",
      )
      if (configOpt) {
        items.push(...flattenConfigOptions(configOpt.options))
      } else if (Array.isArray(probed.models?.availableModels)) {
        for (const entry of probed.models.availableModels) {
          if (entry && typeof entry.modelId === "string") {
            items.push({
              value: entry.modelId,
              label: entry.name?.trim() || entry.modelId,
            })
          }
        }
      }
    }
    if (modelId && !items.some((opt) => opt.value === modelId)) {
      items.unshift({ value: modelId, label: modelId })
    }
    if (items.length === 0) {
      return []
    }
    return [{ value: DEFAULT_VALUE, label: t.cliDefaultOption }, ...items]
  }, [modelId, probed, t.cliDefaultOption])

  const thoughtConfig = useMemo<{
    label: string
    options: SelectOption<string>[]
  } | null>(() => {
    const configOpt = probed?.configOptions?.find(isThoughtOption)
    if (!configOpt) {
      return null
    }
    const items = flattenConfigOptions(configOpt.options)
    if (thoughtLevel && !items.some((opt) => opt.value === thoughtLevel)) {
      items.unshift({ value: thoughtLevel, label: thoughtLevel })
    }
    if (items.length === 0) {
      return null
    }
    return {
      label: configOpt.name?.trim() || t.thinkingLevel,
      options: [{ value: DEFAULT_VALUE, label: t.cliDefaultOption }, ...items],
    }
  }, [probed, t.cliDefaultOption, t.thinkingLevel, thoughtLevel])

  if (!enabled) {
    return null
  }

  const hasControls = modelOptions.length > 0 || thoughtConfig !== null

  return (
    <div
      className="space-y-2.5"
      data-testid={`${testIdPrefix}-cli-options-section`}
    >
      {status === "loading" && !hasControls ? (
        <div
          className="flex items-center gap-1.5 text-[11.5px] text-ink-muted"
          data-testid={`${testIdPrefix}-cli-options-loading`}
        >
          <span
            aria-hidden="true"
            className="h-1.5 w-1.5 animate-[heph-pulse_1.4s_ease-in-out_infinite] rounded-full bg-ink-muted"
          />
          <span>{t.loadingCliOptions}</span>
        </div>
      ) : null}

      {hasControls ? (
        <div className="space-y-2.5">
          {modelOptions.length > 0 ? (
            <div className="text-[11.5px] text-ink-secondary">
              <div className="pb-1">{t.model}</div>
              <Select
                ariaLabel={t.model}
                className="w-full"
                onChange={(next) => onChange({ modelId: next || undefined })}
                options={modelOptions}
                size="sm"
                testId={`${testIdPrefix}-model-select`}
                value={modelId ?? DEFAULT_VALUE}
                variant="field"
              />
            </div>
          ) : null}

          {thoughtConfig ? (
            <div className="text-[11.5px] text-ink-secondary">
              <div className="pb-1">{thoughtConfig.label}</div>
              <Select
                ariaLabel={thoughtConfig.label}
                className="w-full"
                onChange={(next) =>
                  onChange({ thoughtLevel: next || undefined })
                }
                options={thoughtConfig.options}
                size="sm"
                testId={`${testIdPrefix}-thought-select`}
                value={thoughtLevel ?? DEFAULT_VALUE}
                variant="field"
              />
            </div>
          ) : null}
        </div>
      ) : status === "ready" ? (
        <div className="text-[11.5px] leading-relaxed text-ink-muted">
          {t.usingCliDefaults}
        </div>
      ) : status === "unavailable" ? (
        <div
          className="text-[11.5px] leading-relaxed text-ink-muted"
          data-testid={`${testIdPrefix}-cli-options-unavailable`}
        >
          {t.cliOptionsUnavailable}
        </div>
      ) : null}
    </div>
  )
}
