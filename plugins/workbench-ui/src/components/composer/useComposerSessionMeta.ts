import { type AgentProfile, isReasoningOptionId } from "@heph/protocol"
import { useEffect, useMemo, useRef, useState } from "react"
import { useApp } from "../../app-context.js"
import {
  type AccessLevel,
  accessLevelFromAgent,
  agentFieldsFromAccessLevel,
  isPermissionNativeMode,
  mapAccessLevelToNativeMode,
  readDefaultAccessLevel,
} from "../../lib/permissions.js"
import { upsertEntity } from "../../lib/project-helpers.js"

const READONLY_MODE_IDS = new Set(["read-only", "readonly", "plan", "ask-only"])

interface AcpConfigOptionValue {
  value: string
  name?: string
  description?: string | null
}

interface AcpConfigOptionGroup {
  group?: string
  options?: AcpConfigOptionValue[]
}

interface AcpConfigOption {
  id: string
  name?: string
  category?: string | null
  currentValue?: string
  options?: Array<AcpConfigOptionValue | AcpConfigOptionGroup>
}

interface AcpModelInfo {
  modelId: string
  name?: string
}

interface AcpModeInfo {
  id: string
  name?: string
}

export interface AcpCommandInfo {
  name: string
  description?: string
}

interface AcpSessionMeta {
  configOptions?: AcpConfigOption[]
  models?: {
    currentModelId?: string | null
    availableModels?: AcpModelInfo[]
  } | null
  modes?: {
    currentModeId?: string | null
    availableModes?: AcpModeInfo[]
  } | null
  availableCommands?: AcpCommandInfo[]
}

interface DerivedSelect {
  configId: string | null
  currentValue: string
  options: Array<{ value: string; label: string }>
}

interface InteractionModeSelect extends DerivedSelect {
  hasDefaultToggle: boolean
  defaultFallbackModeId?: string
}

function applyOptimisticSessionMeta(
  prev: AcpSessionMeta,
  kind: "model" | "mode" | "config",
  select: DerivedSelect,
  nextValue: string,
): AcpSessionMeta {
  if (select.configId !== null && Array.isArray(prev.configOptions)) {
    return {
      ...prev,
      configOptions: prev.configOptions.map((opt) =>
        opt.id === select.configId ? { ...opt, currentValue: nextValue } : opt,
      ),
    }
  }
  if (kind === "model" && prev.models) {
    return {
      ...prev,
      models: { ...prev.models, currentModelId: nextValue },
    }
  }
  if (kind === "mode" && prev.modes) {
    return {
      ...prev,
      modes: { ...prev.modes, currentModeId: nextValue },
    }
  }
  return prev
}

function buildSessionConfigPayload(
  threadId: string,
  agentProfileId: string,
  kind: "model" | "mode" | "config",
  select: DerivedSelect,
  nextValue: string,
) {
  if (select.configId !== null) {
    return {
      threadId,
      agentProfileId,
      configId: select.configId,
      value: nextValue,
    }
  }
  if (kind === "model") {
    return {
      threadId,
      agentProfileId,
      modelId: nextValue,
    }
  }
  return {
    threadId,
    agentProfileId,
    modeId: nextValue,
  }
}

function flattenConfigOptions(
  raw: AcpConfigOption["options"],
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
            label: nested.name ?? nested.value,
          })
        }
      }
    } else if ("value" in item && typeof item.value === "string") {
      result.push({ value: item.value, label: item.name ?? item.value })
    }
  }
  return result
}

function pickCurrentValue(
  candidate: string | null | undefined,
  options: ReadonlyArray<{ value: string; label: string }>,
): string {
  if (
    candidate !== null &&
    candidate !== undefined &&
    options.some((opt) => opt.value === candidate)
  ) {
    return candidate
  }
  return options[0]?.value ?? ""
}

function isAcpSessionMeta(value: unknown): value is AcpSessionMeta {
  return (
    value !== null &&
    typeof value === "object" &&
    ("configOptions" in value ||
      "models" in value ||
      "modes" in value ||
      "availableCommands" in value)
  )
}

export function useComposerSessionMeta({
  threadId,
  workspaceId,
  workspacePath,
  draftMode,
  draftCandidateKey,
  draftProviderId,
  targetAgent,
  running,
  setComposerError,
}: {
  threadId: string
  workspaceId: string
  workspacePath?: string
  draftMode: boolean
  draftCandidateKey?: string
  draftProviderId?: string
  targetAgent?: AgentProfile
  running: boolean
  setComposerError: (message: string | null) => void
}) {
  const { client, t, stores } = useApp()
  const targetAgentId = targetAgent?.id
  const [confirmedMeta, setConfirmedMeta] = useState<AcpSessionMeta | null>(
    null,
  )
  const [optimisticPatch, setOptimisticPatch] = useState<{
    requestId: number
    kind: "model" | "mode" | "config"
    select: DerivedSelect
    value: string
  } | null>(null)
  const sessionMeta = useMemo(
    () =>
      confirmedMeta && optimisticPatch
        ? applyOptimisticSessionMeta(
            confirmedMeta,
            optimisticPatch.kind,
            optimisticPatch.select,
            optimisticPatch.value,
          )
        : confirmedMeta,
    [confirmedMeta, optimisticPatch],
  )
  const [metaRefreshTick, setMetaRefreshTick] = useState(0)
  const configReqRef = useRef(0)
  const appliedPrefsRef = useRef<Set<string>>(new Set())
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const prevRunningRef = useRef(running)

  useEffect(() => {
    if (prevRunningRef.current && !running) {
      setMetaRefreshTick((tick) => tick + 1)
    }
    prevRunningRef.current = running
  }, [running])
  const provider = draftMode
    ? (targetAgent?.providerId ?? draftProviderId)
    : undefined
  const cwd = draftMode ? workspacePath : undefined
  const metaKey = draftMode
    ? JSON.stringify([workspaceId, targetAgentId, provider, draftCandidateKey])
    : targetAgentId
      ? `${threadId}:${targetAgentId}`
      : ""
  const activeMetaKeyRef = useRef(metaKey)
  const prevMetaKeyRef = useRef<string | null>(null)

  useEffect(() => {
    void metaRefreshTick
    activeMetaKeyRef.current = metaKey
    const keyChanged = prevMetaKeyRef.current !== metaKey
    prevMetaKeyRef.current = metaKey
    if (keyChanged) {
      configReqRef.current += 1
      setOptimisticPatch(null)
      setConfirmedMeta(null)
    }
    if (draftMode ? !provider : !targetAgentId) {
      setConfirmedMeta(null)
      return
    }
    const reqMetaKey = metaKey
    const reqId = configReqRef.current
    let cancelled = false
    const request = draftMode
      ? client.call<AcpSessionMeta | null>("acp.describeOptions", {
          providerId: provider,
          cwd,
          ...(targetAgent?.defaultModel
            ? { modelId: targetAgent.defaultModel }
            : {}),
        })
      : client.call<AcpSessionMeta | null>("acp.getSessionMeta", {
          threadId,
          agentProfileId: targetAgentId,
          hydrate: true,
        })
    void request
      .then((res) => {
        if (
          !cancelled &&
          activeMetaKeyRef.current === reqMetaKey &&
          configReqRef.current === reqId
        ) {
          if (!isAcpSessionMeta(res)) return setConfirmedMeta(null)
          if (!draftMode) return setConfirmedMeta(res)
          setConfirmedMeta({
            ...res,
            models: res.models && {
              ...res.models,
              currentModelId:
                targetAgent?.defaultModel ?? res.models.currentModelId,
            },
            configOptions: res.configOptions?.map((opt) => ({
              ...opt,
              currentValue:
                (opt.category === "model" || opt.id === "model"
                  ? targetAgent?.defaultModel
                  : targetAgent?.defaultConfigOptions?.[opt.id]) ??
                opt.currentValue,
            })),
          })
        }
      })
      .catch(() => {
        if (
          !cancelled &&
          activeMetaKeyRef.current === reqMetaKey &&
          configReqRef.current === reqId
        ) {
          setConfirmedMeta(null)
        }
      })
    return () => {
      cancelled = true
    }
  }, [
    client,
    draftMode,
    provider,
    cwd,
    metaKey,
    metaRefreshTick,
    targetAgent?.defaultModel,
    targetAgent?.defaultConfigOptions,
    targetAgentId,
    threadId,
  ])

  const modelSelect = useMemo<DerivedSelect | null>(() => {
    if (!sessionMeta) {
      return null
    }
    const configOpt = sessionMeta.configOptions?.find(
      (opt) => opt.category === "model" || opt.id === "model",
    )
    if (configOpt) {
      const options = flattenConfigOptions(configOpt.options)
      if (options.length > 0) {
        return {
          configId: configOpt.id,
          currentValue: pickCurrentValue(configOpt.currentValue, options),
          options,
        }
      }
    }
    const avail = sessionMeta.models?.availableModels
    if (Array.isArray(avail) && avail.length > 0) {
      const options = avail.map((m) => ({
        value: m.modelId,
        label: m.name ?? m.modelId,
      }))
      return {
        configId: null,
        currentValue: pickCurrentValue(
          sessionMeta.models?.currentModelId,
          options,
        ),
        options,
      }
    }
    return null
  }, [sessionMeta])

  const [draftAccessLevel, setDraftAccessLevel] = useState<{
    key: string
    level: AccessLevel
  }>()
  const effectiveAccessLevel: AccessLevel =
    draftMode && draftAccessLevel?.key === metaKey
      ? draftAccessLevel.level
      : targetAgent
        ? accessLevelFromAgent(targetAgent)
        : readDefaultAccessLevel()

  const rawModeSelect = useMemo<DerivedSelect | null>(() => {
    if (!sessionMeta) {
      return null
    }
    const avail = sessionMeta.modes?.availableModes
    if (Array.isArray(avail) && avail.length > 0) {
      const options = avail.map((m) => ({
        value: m.id,
        label: m.name ?? m.id,
      }))
      return {
        configId: null,
        currentValue: pickCurrentValue(
          sessionMeta.modes?.currentModeId,
          options,
        ),
        options,
      }
    }
    const configOpt = sessionMeta.configOptions?.find(
      (opt) => opt.category === "mode" || opt.id === "mode",
    )
    if (configOpt) {
      const options = flattenConfigOptions(configOpt.options)
      if (options.length > 0) {
        return {
          configId: configOpt.id,
          currentValue: pickCurrentValue(configOpt.currentValue, options),
          options,
        }
      }
    }
    return null
  }, [sessionMeta])

  const modeSelect = useMemo<InteractionModeSelect | null>(() => {
    if (!rawModeSelect) {
      return null
    }
    const providerId = targetAgent?.providerId ?? ""
    const isReadonlyTarget = targetAgent?.permissionPolicy === "readonly"
    const rawOptions = rawModeSelect.options
    const nonPermOptions = rawOptions.filter(
      (opt) => !isPermissionNativeMode(providerId, opt.value),
    )

    if (isReadonlyTarget) {
      const readonlyOptions = nonPermOptions.filter((opt) =>
        READONLY_MODE_IDS.has(opt.value.trim().toLowerCase()),
      )
      if (readonlyOptions.length === 0) {
        return null
      }
      return {
        configId: rawModeSelect.configId,
        currentValue: pickCurrentValue(
          rawModeSelect.currentValue,
          readonlyOptions,
        ),
        options: readonlyOptions,
        hasDefaultToggle: false,
      }
    }

    if (nonPermOptions.length === 0) {
      return null
    }

    if (nonPermOptions.length === 1 && rawOptions.length > 1) {
      const rawDefaultOpt = rawOptions.find(
        (opt) => opt.value.trim().toLowerCase() === "default",
      )
      const defaultLabel = rawDefaultOpt?.label ?? t.cliDefaultOption
      const options = [
        { value: "default", label: defaultLabel },
        ...nonPermOptions,
      ]
      const currentIsNonPerm = nonPermOptions.some(
        (opt) => opt.value === rawModeSelect.currentValue,
      )
      return {
        configId: rawModeSelect.configId,
        currentValue: currentIsNonPerm ? rawModeSelect.currentValue : "default",
        options,
        hasDefaultToggle: true,
        defaultFallbackModeId: rawDefaultOpt?.value ?? rawOptions[0]?.value,
      }
    }

    return {
      configId: rawModeSelect.configId,
      currentValue: pickCurrentValue(
        rawModeSelect.currentValue,
        nonPermOptions,
      ),
      options: nonPermOptions,
      hasDefaultToggle: false,
    }
  }, [
    rawModeSelect,
    t.cliDefaultOption,
    targetAgent?.providerId,
    targetAgent?.permissionPolicy,
  ])

  const thoughtLevelSelect = useMemo<
    (DerivedSelect & { label: string }) | null
  >(() => {
    if (!sessionMeta || !Array.isArray(sessionMeta.configOptions)) {
      return null
    }
    const configOpt = sessionMeta.configOptions.find(
      (opt) =>
        isReasoningOptionId(opt.id) &&
        opt.category !== "mode" &&
        opt.category !== "model",
    )
    if (!configOpt) {
      return null
    }
    const options = flattenConfigOptions(configOpt.options)
    if (options.length === 0) {
      return null
    }
    return {
      configId: configOpt.id,
      currentValue: pickCurrentValue(configOpt.currentValue, options),
      options,
      label: configOpt.name?.trim() || t.thinkingLevel,
    }
  }, [sessionMeta, t.thinkingLevel])

  useEffect(() => {
    if (draftMode || !sessionMeta || !targetAgent || !metaKey) {
      return
    }
    if (appliedPrefsRef.current.has(metaKey)) {
      return
    }
    appliedPrefsRef.current.add(metaKey)

    const steps: Array<{
      kind: "model" | "mode" | "config"
      select: DerivedSelect
      value: string
    }> = []

    if (rawModeSelect) {
      const currentNativeLower = rawModeSelect.currentValue.trim().toLowerCase()
      if (currentNativeLower === "default") {
        const desiredNativeMode = mapAccessLevelToNativeMode(
          targetAgent.providerId,
          effectiveAccessLevel,
          rawModeSelect.options.map((opt) => opt.value),
        )
        if (
          desiredNativeMode &&
          desiredNativeMode.trim().toLowerCase() !== currentNativeLower
        ) {
          steps.push({
            kind: "mode",
            select: rawModeSelect,
            value: desiredNativeMode,
          })
        }
      }
    }

    if (steps.length === 0) {
      return
    }

    const reqMetaKey = metaKey
    const startReqId = configReqRef.current
    const agentProfileId = targetAgent.id
    void (async () => {
      for (const step of steps) {
        if (
          !mountedRef.current ||
          activeMetaKeyRef.current !== reqMetaKey ||
          configReqRef.current !== startReqId
        ) {
          return
        }
        const payload = buildSessionConfigPayload(
          threadId,
          agentProfileId,
          step.kind,
          step.select,
          step.value,
        )
        try {
          const res = await client.call<AcpSessionMeta | null>(
            "acp.setSessionConfig",
            payload,
          )
          if (
            !mountedRef.current ||
            activeMetaKeyRef.current !== reqMetaKey ||
            configReqRef.current !== startReqId
          ) {
            return
          }
          if (isAcpSessionMeta(res)) {
            setConfirmedMeta(res)
          } else {
            setConfirmedMeta((prev) =>
              prev
                ? applyOptimisticSessionMeta(
                    prev,
                    step.kind,
                    step.select,
                    step.value,
                  )
                : prev,
            )
          }
        } catch {
          // Best-effort initial preference/mode hydration; leave live meta intact.
        }
      }
    })()
  }, [
    client,
    draftMode,
    effectiveAccessLevel,
    metaKey,
    rawModeSelect,
    sessionMeta,
    targetAgent,
    threadId,
  ])

  function updateSessionConfig(
    kind: "model" | "mode" | "config",
    select: DerivedSelect,
    nextValue: string,
  ) {
    if (draftMode) {
      setConfirmedMeta((prev) =>
        prev ? applyOptimisticSessionMeta(prev, kind, select, nextValue) : prev,
      )
      return
    }
    if (!targetAgentId) {
      return
    }
    const reqMetaKey = metaKey
    const reqId = configReqRef.current + 1
    configReqRef.current = reqId

    setComposerError(null)
    setOptimisticPatch({ requestId: reqId, kind, select, value: nextValue })
    const payload = buildSessionConfigPayload(
      threadId,
      targetAgentId,
      kind,
      select,
      nextValue,
    )
    void client
      .call<AcpSessionMeta | null>("acp.setSessionConfig", payload)
      .then((res) => {
        if (
          !mountedRef.current ||
          activeMetaKeyRef.current !== reqMetaKey ||
          configReqRef.current !== reqId
        )
          return
        setConfirmedMeta((prev) =>
          isAcpSessionMeta(res)
            ? res
            : prev && applyOptimisticSessionMeta(prev, kind, select, nextValue),
        )
        setOptimisticPatch((patch) =>
          patch?.requestId === reqId ? null : patch,
        )
      })
      .catch((cause: unknown) => {
        if (
          activeMetaKeyRef.current === reqMetaKey &&
          configReqRef.current === reqId
        ) {
          setOptimisticPatch((patch) =>
            patch?.requestId === reqId ? null : patch,
          )
          setComposerError(
            cause instanceof Error && cause.message.trim().length > 0
              ? cause.message
              : t.requestFailed,
          )
        }
      })
  }

  function handleAccessLevelChange(nextLevel: AccessLevel) {
    if (draftMode) {
      setDraftAccessLevel({ key: metaKey, level: nextLevel })
      return
    }
    if (!targetAgent) {
      return
    }
    const prevAgent = targetAgent
    const patch = agentFieldsFromAccessLevel(nextLevel)
    setComposerError(null)
    stores.agent.set((prev) =>
      upsertEntity(prev, {
        ...prevAgent,
        ...patch,
      }),
    )
    void client
      .call<AgentProfile>("agent.update", {
        agentId: prevAgent.id,
        ...patch,
      })
      .then((updated) => {
        if (updated && typeof updated === "object" && "id" in updated) {
          stores.agent.set((prev) => upsertEntity(prev, updated))
        }
      })
      .catch((cause: unknown) => {
        stores.agent.set((prev) => upsertEntity(prev, prevAgent))
        setComposerError(
          cause instanceof Error && cause.message.trim().length > 0
            ? cause.message
            : t.requestFailed,
        )
      })

    if (rawModeSelect) {
      const rawModeIds = rawModeSelect.options.map((opt) => opt.value)
      const nativeModeId = mapAccessLevelToNativeMode(
        prevAgent.providerId,
        nextLevel,
        rawModeIds,
      )
      if (nativeModeId && nativeModeId !== rawModeSelect.currentValue) {
        updateSessionConfig("mode", rawModeSelect, nativeModeId)
      }
    }
  }

  function handleModelChange(nextValue: string) {
    if (!modelSelect) {
      return
    }
    updateSessionConfig("model", modelSelect, nextValue)
  }

  function handleThoughtLevelChange(nextValue: string) {
    if (!thoughtLevelSelect) {
      return
    }
    updateSessionConfig("config", thoughtLevelSelect, nextValue)
  }

  function handleModeChange(nextValue: string) {
    if (!modeSelect || !rawModeSelect) {
      return
    }
    if (modeSelect.hasDefaultToggle && nextValue === "default") {
      const rawModeIds = rawModeSelect.options.map((opt) => opt.value)
      const nativeModeId =
        (targetAgent
          ? mapAccessLevelToNativeMode(
              targetAgent.providerId,
              effectiveAccessLevel,
              rawModeIds,
            )
          : undefined) ??
        modeSelect.defaultFallbackModeId ??
        rawModeSelect.options[0]?.value
      if (nativeModeId) {
        updateSessionConfig("mode", rawModeSelect, nativeModeId)
      }
      return
    }
    updateSessionConfig("mode", rawModeSelect, nextValue)
  }

  return {
    availableCommands: sessionMeta?.availableCommands,
    modelSelect,
    modeSelect,
    thoughtLevelSelect,
    effectiveAccessLevel,
    handleAccessLevelChange,
    handleModelChange,
    handleThoughtLevelChange,
    handleModeChange,
  }
}
