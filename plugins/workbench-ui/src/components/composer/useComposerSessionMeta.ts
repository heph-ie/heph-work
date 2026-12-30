import {
  type AgentProfile,
  isPermissionNativeMode,
  isReadonlyNativeMode,
  isReasoningOptionId,
  mapAccessLevelToNativeMode,
} from "@heph/protocol"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useApp } from "../../app-context.js"
import { useStore } from "../../hooks.js"
import {
  ACCESS_LEVELS,
  type AccessLevel,
  accessLevelFromAgent,
  agentFieldsFromAccessLevel,
  readDefaultAccessLevel,
  updateAgentAccess,
} from "../../lib/permissions.js"
import { upsertEntity } from "../../lib/project-helpers.js"
import type { EnginePreset } from "../../lib/useEngineIds.js"
import { type AcpConfigOption, flattenConfigOptions } from "./configOptions.js"

interface AcpModelInfo {
  modelId: string
  name?: string
}

interface AcpModeInfo {
  id: string
  name?: string
}

export interface AcpCommandInfo {
  inputHint?: string
  name: string
  description?: string
}

interface AcpSessionMeta {
  available?: boolean
  error?: string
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

type SessionMetaResource =
  | { key: string; status: "ready"; meta: AcpSessionMeta | null }
  | { key: string; status: "failed"; error: string }
  | { key: string; status: "loading" }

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
  draftAccessLocked,
  draftCandidateKey,
  draftEngine,
  targetAgent,
  running,
  setComposerError,
}: {
  threadId: string
  workspaceId: string
  workspacePath?: string
  draftMode: boolean
  draftAccessLocked?: AccessLevel
  draftCandidateKey?: string
  draftEngine?: EnginePreset
  targetAgent?: AgentProfile
  running: boolean
  setComposerError: (message: string | null) => void
}) {
  const { client, t, stores } = useApp()
  const generation = client.endpointGeneration
  // Ensuring an engine on send must preserve draft choices on retry.
  const targetAgentId = draftCandidateKey ?? targetAgent?.id
  const [resource, setResource] = useState<SessionMetaResource>({
    key: "",
    status: "loading",
  })
  const confirmedMeta = resource.status === "ready" ? resource.meta : null
  const setConfirmedMeta = useCallback(
    (
      next:
        | AcpSessionMeta
        | null
        | ((prev: AcpSessionMeta | null) => AcpSessionMeta | null),
    ) => {
      setResource((prev) => ({
        key: prev.key,
        status: "ready",
        meta:
          typeof next === "function"
            ? next(prev.status === "ready" ? prev.meta : null)
            : next,
      }))
    },
    [],
  )
  const [optimisticPatch, setOptimisticPatch] = useState<{
    requestId: number
    kind: "model" | "mode" | "config"
    select: DerivedSelect
    value: string
  } | null>(null)
  const selectedMeta = useMemo(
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
  const retryKey = useRef<string | null>(null)
  const configReqRef = useRef(0)
  const appliedPrefsRef = useRef<Set<string>>(new Set())
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    if (draftMode || !targetAgentId) return
    return client.subscribeEvents?.((event) => {
      if (
        event.type === "acp.commands_changed" &&
        event.payload.threadId === threadId &&
        event.payload.agentProfileId === targetAgentId
      )
        setMetaRefreshTick((tick) => tick + 1)
    })
  }, [client, draftMode, targetAgentId, threadId])

  const prevRunningRef = useRef(running)

  useEffect(() => {
    if (prevRunningRef.current && !running) {
      setMetaRefreshTick((tick) => tick + 1)
    }
    prevRunningRef.current = running
  }, [running])
  const defaults = draftEngine ?? targetAgent
  const provider = draftMode
    ? (targetAgent?.providerId ?? draftEngine?.id)
    : undefined
  const cwd = draftMode ? workspacePath : undefined
  const metaKey = draftMode
    ? JSON.stringify([generation, workspaceId, targetAgentId, provider])
    : targetAgentId
      ? JSON.stringify([generation, threadId, targetAgentId])
      : ""
  const activeMetaKeyRef = useRef<string | null>(null)
  const sessionMeta = resource.key === metaKey ? selectedMeta : null

  useEffect(() => {
    void metaRefreshTick
    const retry = retryKey.current === metaKey ? { retryProbe: true } : {}
    retryKey.current = null
    if (activeMetaKeyRef.current !== metaKey) {
      activeMetaKeyRef.current = metaKey
      setResource({ key: metaKey, status: "loading" })
      configReqRef.current += 1
      setOptimisticPatch(null)
    } else if (retry.retryProbe) {
      setResource({ key: metaKey, status: "loading" })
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
          ...retry,
          providerId: provider,
          cwd,
          ...(defaults?.defaultModel ? { modelId: defaults.defaultModel } : {}),
        })
      : client.call<AcpSessionMeta | null>("acp.getSessionMeta", {
          threadId,
          agentProfileId: targetAgentId,
          hydrate: true,
          reportProbeError: true,
          ...retry,
        })
    void request
      .then((res) => {
        if (
          !cancelled &&
          activeMetaKeyRef.current === reqMetaKey &&
          configReqRef.current === reqId
        ) {
          if (res?.available === false) {
            return setResource({
              key: reqMetaKey,
              status: "failed",
              error:
                typeof res.error === "string" && res.error.trim()
                  ? res.error
                  : t.requestFailed,
            })
          }
          if (!isAcpSessionMeta(res)) return setConfirmedMeta(null)
          if (!draftMode) return setConfirmedMeta(res)
          setConfirmedMeta({
            ...res,
            models: res.models && {
              ...res.models,
              currentModelId:
                defaults?.defaultModel ?? res.models.currentModelId,
            },
            configOptions: res.configOptions?.map((opt) => ({
              ...opt,
              currentValue:
                (opt.category === "model" || opt.id === "model"
                  ? defaults?.defaultModel
                  : defaults?.defaultConfigOptions?.[opt.id]) ??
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
          setResource({
            key: reqMetaKey,
            status: "failed",
            error: t.requestFailed,
          })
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
    t.requestFailed,
    defaults?.defaultModel,
    defaults?.defaultConfigOptions,
    targetAgentId,
    threadId,
    setConfirmedMeta,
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
  const defaultAccessLevel = targetAgent
    ? accessLevelFromAgent(targetAgent)
    : draftEngine
      ? (draftEngine.permissionPolicy ?? "ask")
      : readDefaultAccessLevel()
  const requestedAccessLevel = draftMode
    ? (draftAccessLocked ??
      (draftAccessLevel?.key === metaKey
        ? draftAccessLevel.level
        : defaultAccessLevel))
    : defaultAccessLevel
  const threads = useStore(stores.thread)
  const accessCeiling = draftMode
    ? defaults
      ? defaultAccessLevel
      : undefined
    : threads.find((thread) => thread.id === threadId)?.permissionPolicyCeiling
  const effectiveAccessLevel =
    accessCeiling &&
    ACCESS_LEVELS.indexOf(requestedAccessLevel) >
      ACCESS_LEVELS.indexOf(accessCeiling)
      ? accessCeiling
      : requestedAccessLevel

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
    const isReadonlyTarget = effectiveAccessLevel === "readonly"
    const rawOptions = rawModeSelect.options
    const nonPermOptions = rawOptions.filter(
      (opt) => !isPermissionNativeMode(providerId, opt.value),
    )

    if (isReadonlyTarget) {
      const readonlyOptions = nonPermOptions.filter((opt) =>
        isReadonlyNativeMode(opt.value),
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
    effectiveAccessLevel,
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
    setConfirmedMeta,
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
    if (
      !targetAgent ||
      (targetAgent.kind === "engine" && targetAgent.workspaceId)
    ) {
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
    void updateAgentAccess(client, prevAgent, nextLevel)
      .then((updated) => {
        if (client.endpointGeneration !== generation) return
        if (updated && typeof updated === "object" && "id" in updated) {
          stores.agent.set((prev) => upsertEntity(prev, updated))
        }
      })
      .catch((cause: unknown) => {
        if (client.endpointGeneration !== generation) return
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
    probeError:
      resource.key === metaKey && resource.status === "failed"
        ? resource.error
        : null,
    retryProbe() {
      retryKey.current = metaKey
      setMetaRefreshTick((tick) => tick + 1)
    },
    availableCommands: sessionMeta?.availableCommands,
    modelSelect,
    modeSelect,
    thoughtLevelSelect,
    accessCeiling,
    effectiveAccessLevel,
    handleAccessLevelChange,
    handleModelChange,
    handleThoughtLevelChange,
    handleModeChange,
  }
}
