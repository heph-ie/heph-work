import type { ComposerContextInput } from "@heph/plugin-sdk/client"
import type {
  AgentAvatar as AgentAvatarModel,
  AgentProfile,
  PermissionPolicy,
} from "@heph/protocol"
import {
  ArrowUp,
  Eye,
  Folder,
  Pencil,
  Plus,
  ShieldAlert,
  Square,
  Zap,
} from "lucide-react"
import {
  Fragment,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import { flushSync } from "react-dom"
import { useApp } from "../app-context.js"
import { useStore, useUiSlots } from "../hooks.js"
import { isImeCompositionKey } from "../lib/ime.js"
import {
  type AccessLevel,
  accessLevelFromAgent,
  agentFieldsFromAccessLevel,
  isPermissionNativeMode,
  mapAccessLevelToNativeMode,
  readAgentSessionPrefs,
  readDefaultAccessLevel,
  writeAgentSessionPrefs,
} from "../lib/permissions.js"
import {
  collectDescendantTasks,
  isActiveAgent,
  upsertEntity,
} from "../lib/project-helpers.js"
import {
  dispatchInsertComposerQuote,
  HEPH_INSERT_COMPOSER_QUOTE_EVENT,
} from "../lib/ui-events.js"
import { AgentAvatar } from "../primitives/AgentAvatar.js"
import type { SelectOption } from "../primitives/Select.js"
import { RpcCallError } from "../rpc-client.js"
import type { CommandResultMessage } from "../stores.js"
import { ComposerContextChip } from "./ComposerContextChip.js"
import { ComposerImageThumbnails } from "./ComposerImageThumbnails.js"
import {
  ComposerOptionsPopover,
  ComposerPermissionsChip,
} from "./ComposerOptionsPopover.js"
import { isDelegatedTaskActive } from "./DelegatedTaskRows.js"
import {
  RichComposerEditor,
  type RichComposerHandle,
} from "./RichComposerEditor.js"
import { SlotMount } from "./SlotMount.js"

const menuSurface =
  "absolute bottom-full left-0 right-0 z-30 mb-2 rounded-[10px] border border-hairline bg-surface p-1 shadow-popover max-h-[260px] overflow-y-auto"
const menuHeading = "px-2.5 pb-0.5 pt-1 text-[11px] font-medium text-ink-muted"

const READONLY_MODE_IDS = new Set(["read-only", "readonly", "plan", "ask-only"])

function AccessLevelIcon({ level }: { level: AccessLevel }): ReactNode {
  switch (level) {
    case "readonly":
      return (
        <Eye aria-hidden className="shrink-0" size={13} strokeWidth={1.75} />
      )
    case "ask":
      return (
        <ShieldAlert
          aria-hidden
          className="shrink-0"
          size={13}
          strokeWidth={1.75}
        />
      )
    case "accept_edits":
      return (
        <Pencil aria-hidden className="shrink-0" size={13} strokeWidth={1.75} />
      )
    case "full_access":
      return (
        <Zap aria-hidden className="shrink-0" size={13} strokeWidth={1.75} />
      )
  }
}

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/
const FENCE_CLOSE = /^(`{3,}|~{3,})$/

function blankInlineCode(line: string): string {
  const chars = line.split("")
  let i = 0
  while (i < chars.length) {
    if (chars[i] !== "`") {
      i += 1
      continue
    }
    let runEnd = i
    while (runEnd < chars.length && chars[runEnd] === "`") {
      runEnd += 1
    }
    const runLength = runEnd - i
    let closer = -1
    let k = runEnd
    while (k < chars.length) {
      if (chars[k] !== "`") {
        k += 1
        continue
      }
      let runEnd2 = k
      while (runEnd2 < chars.length && chars[runEnd2] === "`") {
        runEnd2 += 1
      }
      if (runEnd2 - k === runLength) {
        closer = k
        break
      }
      k = runEnd2
    }
    if (closer === -1) {
      i = runEnd
      continue
    }
    for (let p = i; p < closer + runLength; p += 1) {
      chars[p] = " "
    }
    i = closer + runLength
  }
  return chars.join("")
}

function blankMarkdownCode(markdown: string): string {
  const lines = markdown.split("\n")
  const out: string[] = []
  let fence: { marker: "`" | "~"; length: number } | undefined
  for (const line of lines) {
    if (fence) {
      const close = FENCE_CLOSE.exec(line.trimStart())
      if (
        close &&
        close[1][0] === fence.marker &&
        close[1].length >= fence.length
      ) {
        fence = undefined
      }
      out.push(" ".repeat(line.length))
      continue
    }
    const open = FENCE_OPEN.exec(line)
    if (open) {
      fence = { marker: open[1][0] === "`" ? "`" : "~", length: open[1].length }
      out.push(" ".repeat(line.length))
      continue
    }
    out.push(blankInlineCode(line))
  }
  return out.join("\n")
}

function extractMentionedAgentIds(
  markdown: string,
  activeAgents: readonly AgentProfile[],
  activeMemberIds: readonly string[],
  leadAgentId: string | undefined,
): string[] {
  const candidates = activeAgents.filter(
    (agent) => activeMemberIds.includes(agent.id) && agent.id !== leadAgentId,
  )
  if (candidates.length === 0) {
    return []
  }
  const byLowerName = new Map(
    candidates.map((agent) => [agent.name.toLowerCase(), agent.id]),
  )
  const alternation = candidates
    .map((agent) => agent.name)
    .sort((a, b) => b.length - a.length)
    .map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("|")
  const blanked = blankMarkdownCode(markdown)
  const pattern = new RegExp(`(?<![\\w@])@(?:${alternation})(?![\\w-])`, "gi")
  const ids: string[] = []
  const seen = new Set<string>()
  for (const match of blanked.matchAll(pattern)) {
    const id = byLowerName.get(match[0].slice(1).toLowerCase())
    if (id && !seen.has(id)) {
      seen.add(id)
      ids.push(id)
    }
  }
  return ids
}

interface AgentMention {
  kind: "agent"
  id: string
  providerId: string
  label: string
  avatar?: AgentAvatarModel
  permissionPolicy: PermissionPolicy
  description?: string
}

interface FileMention {
  kind: "file"
  id: string
  label: string
  name: string
}

type MentionCandidate = AgentMention | FileMention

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

let commandResultId = 0

interface AcpCommandInfo {
  name: string
  description?: string
}

interface SlashCandidate extends AcpCommandInfo {
  source: "agent" | "skill" | "mcp" | "workbench" | "plugin"
  group: string
}

interface McpServer {
  id: string
  command: string
  workspaceId?: string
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

export interface DraftSubmitPayload {
  body: string
  files: File[]
  mentionedAgentIds: string[]
  accessLevel: AccessLevel
  modelId?: string
  thoughtLevel?: string
}

type DraftContext = Pick<
  ComposerContextInput,
  "title" | "subtitle" | "kind" | "text" | "note"
> & {
  id: string
}

function isContextInput(value: unknown): value is ComposerContextInput {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const { title, subtitle, kind, text, note, files, target, submit } =
    value as Partial<ComposerContextInput>
  return (
    typeof title === "string" &&
    title.trim() !== "" &&
    (note === undefined || typeof note === "string") &&
    (subtitle === undefined || typeof subtitle === "string") &&
    (kind === undefined ||
      ["element", "pdf", "file", "generic"].includes(kind)) &&
    (submit === undefined || typeof submit === "boolean") &&
    typeof text === "string" &&
    text.trim() !== "" &&
    (files === undefined ||
      (Array.isArray(files) &&
        Array.from(files).every((file) => file instanceof File))) &&
    (target === undefined ||
      (target !== null &&
        typeof target === "object" &&
        !Array.isArray(target) &&
        typeof target.workspaceId === "string" &&
        target.workspaceId.trim() !== "" &&
        (target.threadId === undefined ||
          (typeof target.threadId === "string" &&
            target.threadId.trim() !== ""))))
  )
}

function draftContext(id: string, payload: ComposerContextInput): DraftContext {
  const { title, subtitle, kind, text } = payload
  let note = payload.note?.trim()
  // Older element selections prepend the annotation to the first heading.
  if (!note && kind === "element" && !text.startsWith("## Picked element")) {
    const heading = text.search(/\n\n## Picked elements?\n/)
    if (heading > 0) note = text.slice(0, heading).trim()
  }
  const metadata =
    note && text.startsWith(`${note}\n\n`) ? text.slice(note.length + 2) : text
  return { id, title, subtitle, kind, note, text: metadata }
}

function quoteContext({ title, text }: DraftContext) {
  // Keep embedded Markdown and @mentions inside the reference, including in the title.
  const content = `${title}\n${text}`
  let length = 3
  for (const run of content.matchAll(/`+/g))
    length = Math.max(length, run[0].length + 1)
  const fence = "`".repeat(length)
  return `${fence}quoted_reference\n${content}\n${fence}`
}

interface UploadedAttachment {
  contextId?: string
  id: string
  file: File
  artifactId?: string
}

export function ChatComposer({
  threadId,
  workspaceId,
  channelId,
  memberAgentIds,
  leadAgentId,
  isSubagent = false,
  worktreePath,
  workspacePath,

  draftMode = false,
  onSubmitDraft,
  draftFooterSlot,
  draftProviderId,
  draftCandidateKey,
  draftDefaultAccessLevel,
  placeholder,
  compact = false,
}: {
  threadId: string
  workspaceId: string
  channelId?: string
  memberAgentIds: readonly string[]
  leadAgentId?: string
  isSubagent?: boolean
  worktreePath?: string
  workspacePath?: string
  hideMemberStrip?: boolean
  draftMode?: boolean
  onSubmitDraft?: (payload: DraftSubmitPayload) => Promise<void>
  draftFooterSlot?: ReactNode
  draftProviderId?: string
  draftCandidateKey?: string
  draftDefaultAccessLevel?: AccessLevel
  placeholder?: string
  compact?: boolean
}) {
  const {
    client,
    stores,
    ui,
    toast,
    preferences,
    streamWidth,
    t,
    openDiff,
    setInspector,
  } = useApp()
  const actions = useUiSlots(ui, "composerAction")
  const slashCommands = useUiSlots(ui, "slashCommand")
  const clientCommands = useMemo(() => {
    const commands = new Map<string, (typeof slashCommands)[number]>()
    for (const command of slashCommands) {
      const name = command.name.replace(/^\//, "")
      if (name && !commands.has(name)) commands.set(name, { ...command, name })
    }
    return commands
  }, [slashCommands])
  const agents = useStore(stores.agent)
  const memberSessions = useStore(stores.memberSession)
  const gates = useStore(stores.gate)
  const delegatedTasks = useStore(stores.delegatedTask)
  const worktrees = useStore(stores.worktree)
  const daemon = useStore(stores.daemon)
  const [body, setBody] = useState("")
  const [before, setBefore] = useState("")
  const [dragging, setDragging] = useState(false)
  const [sending, setSending] = useState(false)
  const nextContext = useRef(0)
  const [contexts, setContexts] = useState<DraftContext[]>([])
  const [attachments, setAttachments] = useState<UploadedAttachment[]>([])
  const [composerError, setComposerError] = useState<string | null>(null)
  const [mentionIndex, setMentionIndex] = useState(0)
  const [dismissedQuery, setDismissedQuery] = useState<string | null>(null)
  const [fileMentions, setFileMentions] = useState<FileMention[]>([])
  const [slashIndex, setSlashIndex] = useState(0)
  const [dismissedSlashQuery, setDismissedSlashQuery] = useState<string | null>(
    null,
  )
  const [sessionMeta, setSessionMeta] = useState<AcpSessionMeta | null>(null)
  const [metaRefreshTick, setMetaRefreshTick] = useState(0)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const editorRef = useRef<RichComposerHandle>(null)
  useEffect(() => {
    if (isSubagent) return
    function appendQuote({
      detail: { text },
    }: WindowEventMap[typeof HEPH_INSERT_COMPOSER_QUOTE_EVENT]) {
      const editor = editorRef.current
      if (!editor || !text) return
      const draft = editor.getText()
      editor.setText(
        draft + (draft && !draft.endsWith("\n") ? "\n" : "") + text,
      )
      editor.focus()
    }
    window.addEventListener(HEPH_INSERT_COMPOSER_QUOTE_EVENT, appendQuote)
    const unregister = ui?.actions.register(
      "composer.insertText",
      (payload) => {
        const text =
          payload && typeof payload === "object" && "text" in payload
            ? payload.text
            : payload
        if (typeof text !== "string" || !text || !editorRef.current) return
        dispatchInsertComposerQuote(text)
        return { inserted: true }
      },
    )
    return () => {
      unregister?.()
      window.removeEventListener(HEPH_INSERT_COMPOSER_QUOTE_EVENT, appendQuote)
    }
  }, [isSubagent, ui])

  const [fileIds, setFileIds] = useState(new Set<string>())
  const uploading =
    sending || (!draftMode && attachments.some((a) => !a.artifactId))
  const staged = contexts.length > 0 || (draftMode && attachments.length > 0)
  const turns = useStore(stores.turn)
  const canSend = (body.trim() !== "" || staged) && !uploading
  const showStop =
    !draftMode &&
    !isSubagent &&
    !canSend &&
    turns.some(
      (turn) => turn.threadId === threadId && turn.status === "running",
    )
  const images = attachments
    .filter((a) => a.file.type.startsWith("image/"))
    .map((a) => ({ ...a, uploading: !draftMode && !a.artifactId }))
  const fileReqRef = useRef(0)
  const configReqRef = useRef(0)
  const appliedPrefsRef = useRef<Set<string>>(new Set())
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const activeAgents = useMemo(() => agents.filter(isActiveAgent), [agents])
  const activeMemberIds = useMemo(
    () => memberAgentIds.filter((id) => activeAgents.some((a) => a.id === id)),
    [activeAgents, memberAgentIds],
  )
  const leadAgent = leadAgentId
    ? activeAgents.find((a) => a.id === leadAgentId)
    : draftMode
      ? undefined
      : activeAgents.find((a) => activeMemberIds.includes(a.id))

  const running = memberSessions.some(
    (session) => session.threadId === threadId && session.status === "running",
  )
  const prevRunningRef = useRef(running)

  useEffect(() => {
    if (prevRunningRef.current && !running) {
      setMetaRefreshTick((tick) => tick + 1)
    }
    prevRunningRef.current = running
  }, [running])

  // Keep SessionMeta (Model/Mode selectors) pinned to the Lead agent;
  // @mentions delegate via Lead rather than retargeting the composer.
  const targetAgentId = leadAgent?.id

  const descendantTasks = useMemo(
    () => collectDescendantTasks(threadId, delegatedTasks),
    [delegatedTasks, threadId],
  )
  const activeDelegatedTasks = useMemo(
    () =>
      descendantTasks
        .filter((task) => isDelegatedTaskActive(task.status))
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
    [descendantTasks],
  )
  const hasWaitingChildGate = useMemo(() => {
    const childIds = new Set(descendantTasks.map((task) => task.childThreadId))
    return gates.some(
      (gate) => gate.status === "pending" && childIds.has(gate.threadId),
    )
  }, [descendantTasks, gates])
  const hasWaitingQuestion = activeDelegatedTasks.some(
    (task) => task.status === "waiting_question",
  )
  const latestActiveTask = activeDelegatedTasks.at(-1)

  const targetAgent = targetAgentId
    ? activeAgents.find((a) => a.id === targetAgentId)
    : undefined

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
      setSessionMeta(null)
    }
    if (draftMode ? !provider : !targetAgentId) {
      setSessionMeta(null)
      return
    }
    const reqMetaKey = metaKey
    const reqId = configReqRef.current
    let cancelled = false
    const request = draftMode
      ? client
          .call<AcpSessionMeta | null>("acp.getSessionOptions", {
            providerId: provider,
            cwd,
          })
          .catch((error) => {
            if (!(error instanceof RpcCallError && error.code === -32601))
              throw error
            return client.call<AcpSessionMeta | null>("acp.describeOptions", {
              providerId: provider,
              cwd,
            })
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
          setSessionMeta(isAcpSessionMeta(res) ? res : null)
        }
      })
      .catch(() => {
        if (
          !cancelled &&
          activeMetaKeyRef.current === reqMetaKey &&
          configReqRef.current === reqId
        ) {
          setSessionMeta(null)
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
        : ((draftMode ? draftDefaultAccessLevel : undefined) ??
          readDefaultAccessLevel())

  const accessOptions = useMemo<readonly SelectOption<AccessLevel>[]>(
    () => [
      {
        value: "readonly",
        label: t.accessReadonly,
        description: t.accessReadonlyDesc,
        icon: <AccessLevelIcon level="readonly" />,
      },
      {
        value: "ask",
        label: t.accessAsk,
        description: t.accessAskDesc,
        icon: <AccessLevelIcon level="ask" />,
      },
      {
        value: "accept_edits",
        label: t.accessAcceptEdits,
        description: t.accessAcceptEditsDesc,
        icon: <AccessLevelIcon level="accept_edits" />,
      },
      {
        value: "full_access",
        label: t.accessFullAccess,
        description: t.accessFullAccessDesc,
        icon: <AccessLevelIcon level="full_access" />,
      },
    ],
    [
      t.accessAcceptEdits,
      t.accessAcceptEditsDesc,
      t.accessAsk,
      t.accessAskDesc,
      t.accessFullAccess,
      t.accessFullAccessDesc,
      t.accessReadonly,
      t.accessReadonlyDesc,
    ],
  )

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
        opt.category === "thought_level" ||
        opt.id === "thought_level" ||
        opt.category === "reasoning_effort" ||
        opt.id === "effort" ||
        opt.id === "reasoning_effort",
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

    const prefs = readAgentSessionPrefs(targetAgent.id)
    const steps: Array<{
      kind: "model" | "mode" | "config"
      select: DerivedSelect
      value: string
    }> = []

    if (
      prefs.modelId &&
      modelSelect &&
      prefs.modelId !== modelSelect.currentValue &&
      modelSelect.options.some((opt) => opt.value === prefs.modelId)
    ) {
      steps.push({
        kind: "model",
        select: modelSelect,
        value: prefs.modelId,
      })
    }

    const savedThought =
      prefs.thoughtLevel ??
      (thoughtLevelSelect?.configId
        ? prefs.configValues?.[thoughtLevelSelect.configId]
        : undefined)
    if (
      savedThought &&
      thoughtLevelSelect &&
      savedThought !== thoughtLevelSelect.currentValue &&
      thoughtLevelSelect.options.some((opt) => opt.value === savedThought)
    ) {
      steps.push({
        kind: "config",
        select: thoughtLevelSelect,
        value: savedThought,
      })
    }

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
            setSessionMeta(res)
          } else {
            setSessionMeta((prev) =>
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
    modelSelect,
    rawModeSelect,
    sessionMeta,
    targetAgent,
    thoughtLevelSelect,
    threadId,
  ])

  const mentionQuery = useMemo(() => {
    const match = /(?:^|\s)@([\w./-]*)$/.exec(before)
    return match ? match[1] : null
  }, [before])

  const agentMentions = useMemo<AgentMention[]>(() => {
    if (mentionQuery === null || mentionQuery === dismissedQuery) {
      return []
    }
    const needle = mentionQuery.toLowerCase()
    return activeAgents
      .filter((agent) => activeMemberIds.includes(agent.id))
      .filter((agent) => agent.name.toLowerCase().includes(needle))
      .map((agent) => ({
        kind: "agent",
        id: agent.id,
        providerId: agent.providerId,
        label: agent.name,
        avatar: agent.avatar,
        permissionPolicy: agent.permissionPolicy,
        description: agent.description,
      }))
  }, [activeAgents, activeMemberIds, dismissedQuery, mentionQuery])

  useEffect(() => {
    if (mentionQuery === null || mentionQuery === dismissedQuery) {
      setFileMentions([])
      return
    }
    let cancelled = false
    const reqId = fileReqRef.current + 1
    fileReqRef.current = reqId
    const timer = setTimeout(() => {
      void client
        .call<Array<{ path: string; name: string }>>("workspace.listFiles", {
          workspaceId,
          threadId: threadId || undefined,
          query: mentionQuery,
          limit: 8,
        })
        .then((res) => {
          if (cancelled || fileReqRef.current !== reqId) {
            return
          }
          if (Array.isArray(res)) {
            setFileMentions(
              res
                .filter(
                  (item): item is { path: string; name: string } =>
                    item !== null &&
                    typeof item === "object" &&
                    typeof item.path === "string" &&
                    typeof item.name === "string",
                )
                .map((item) => ({
                  kind: "file" as const,
                  id: item.path,
                  label: item.path,
                  name: item.name,
                })),
            )
          } else {
            setFileMentions([])
          }
        })
        .catch(() => {
          if (!cancelled && fileReqRef.current === reqId) {
            setFileMentions([])
          }
        })
    }, 150)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [client, dismissedQuery, mentionQuery, threadId, workspaceId])

  const mentionCandidates = useMemo<MentionCandidate[]>(() => {
    if (mentionQuery === null || mentionQuery === dismissedQuery) {
      return []
    }
    return [...agentMentions, ...fileMentions]
  }, [agentMentions, dismissedQuery, fileMentions, mentionQuery])

  const [pluginCommands, setPluginCommands] = useState<AcpCommandInfo[]>([])
  const commandRequest = useRef<Promise<AcpCommandInfo[]> | null>(null)
  const endpoint = daemon.endpoint?.url
  // biome-ignore lint/correctness/useExhaustiveDependencies: switchDaemon reuses the client
  useEffect(() => {
    async function loadCommands() {
      try {
        const commands = await client.call<AcpCommandInfo[]>("commands.list")
        return Array.isArray(commands) ? commands : []
      } catch (error) {
        // Older daemons have no plugin commands. Other failures leave routing
        // unknown, so a slash submission must not fall through to the agent.
        if (error instanceof RpcCallError && error.code === -32601) return []
        throw error
      }
    }
    setPluginCommands([])
    if (daemon.state !== "online" && daemon.state !== "idle") return
    const request = loadCommands()
    commandRequest.current = request
    void request
      .then((commands) => {
        if (commandRequest.current === request) setPluginCommands(commands)
      })
      .catch(() => {})
    return () => {
      commandRequest.current = null
    }
  }, [client, endpoint, daemon.state])

  const [installedSkills, setInstalledSkills] = useState<AcpCommandInfo[]>([])
  const [mcpServers, setMcpServers] = useState<McpServer[]>([])
  useEffect(() => {
    let active = true
    setInstalledSkills([])
    setMcpServers([])
    async function loadSkills() {
      const skills = await client.skillsList(workspaceId)
      if (active && Array.isArray(skills)) setInstalledSkills(skills)
    }
    async function loadServers() {
      const servers = await client.call<McpServer[]>("mcp.list")
      if (active && Array.isArray(servers))
        setMcpServers(
          servers.filter(
            (server) =>
              !server.workspaceId || server.workspaceId === workspaceId,
          ),
        )
    }
    void loadSkills().catch(() => {})
    void loadServers().catch(() => {})
    return () => {
      active = false
    }
  }, [client, workspaceId])

  const slashQuery =
    mentionQuery === null
      ? (/(?:^|\s)\/([\w.:/-]*)$/.exec(before)?.[1] ?? null)
      : null
  const slashCandidates = useMemo<SlashCandidate[]>(() => {
    if (slashQuery === null || slashQuery === dismissedSlashQuery) return []
    const needle = slashQuery.toLowerCase()
    const candidates: SlashCandidate[] = []
    function add(
      source: SlashCandidate["source"],
      group: string,
      commands: AcpCommandInfo[],
    ) {
      for (const { name, description } of commands) {
        if (
          name.toLowerCase().includes(needle) ||
          description?.toLowerCase().includes(needle)
        ) {
          candidates.push({ source, group, name, description })
        }
      }
    }
    if (before.trimStart().startsWith("/") && !/\s/.test(before.trimStart())) {
      add("plugin", t.skills.commandsGroupLabel, [
        ...clientCommands.values(),
        ...pluginCommands.filter(({ name }) => !clientCommands.has(name)),
      ])
    }
    add("agent", t.slashGroupAgent, sessionMeta?.availableCommands ?? [])
    add("skill", t.skills.groupLabel, installedSkills)
    add(
      "mcp",
      t.slashGroupMcp,
      mcpServers.map((server) => ({
        name: `mcp:${server.id}`,
        description: server.command,
      })),
    )
    add("workbench", t.slashGroupWorkbench, [
      { name: "clear", description: t.slashCmdClearDesc },
    ])
    return candidates
  }, [
    slashQuery,
    before,
    pluginCommands,
    clientCommands,
    dismissedSlashQuery,
    sessionMeta?.availableCommands,
    installedSkills,
    mcpServers,
    t,
  ])

  function applyMention(mention: MentionCandidate) {
    editorRef.current?.replaceQueryBeforeCaret("@", {
      kind: mention.kind,
      id: mention.id,
      token: `@${mention.label}`,
      ...(mention.kind === "file"
        ? { label: mention.name, path: mention.label }
        : { label: mention.label, providerId: mention.providerId }),
    })
  }

  function applySlashCommand(cmd: SlashCandidate) {
    const editor = editorRef.current
    if (cmd.source !== "workbench") {
      editor?.replaceQueryBeforeCaret("/", {
        kind: "command",
        source: cmd.source,
        id: cmd.name,
        label: cmd.name,
        token: `/${cmd.name}`,
      })
    } else if (cmd.name === "clear") {
      editor?.clear()
      setAttachments([])
      setContexts([])
      setComposerError(null)
    }
    setSlashIndex(0)
    setDismissedSlashQuery(null)
    editorRef.current?.focus()
  }

  function updateSessionConfig(
    kind: "model" | "mode" | "config",
    select: DerivedSelect,
    nextValue: string,
  ) {
    if (draftMode) {
      setSessionMeta((prev) =>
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
    const prevMeta = sessionMeta
    setComposerError(null)
    setSessionMeta((prev) =>
      prev ? applyOptimisticSessionMeta(prev, kind, select, nextValue) : prev,
    )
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
          activeMetaKeyRef.current === reqMetaKey &&
          configReqRef.current === reqId &&
          isAcpSessionMeta(res)
        ) {
          setSessionMeta(res)
        }
      })
      .catch((cause: unknown) => {
        if (
          activeMetaKeyRef.current === reqMetaKey &&
          configReqRef.current === reqId
        ) {
          setSessionMeta(prevMeta)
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
    if (!draftMode && targetAgentId) {
      writeAgentSessionPrefs(targetAgentId, { modelId: nextValue })
    }
    updateSessionConfig("model", modelSelect, nextValue)
  }

  function handleThoughtLevelChange(nextValue: string) {
    if (!thoughtLevelSelect) {
      return
    }
    if (!draftMode && targetAgentId) {
      writeAgentSessionPrefs(targetAgentId, {
        thoughtLevel: nextValue,
        ...(thoughtLevelSelect.configId
          ? { configValues: { [thoughtLevelSelect.configId]: nextValue } }
          : {}),
      })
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

  const sendInFlight = useRef(false)
  async function submit(contextId?: string, ids: (string | undefined)[] = []) {
    if (
      contextId &&
      (!contexts.some((c) => c.id === contextId) ||
        !ids.every((id) =>
          attachments.some((a) => a.id === id && a.contextId === contextId),
        ))
    )
      return false
    const rawBody = editorRef.current?.getText() ?? body
    const trimmed = rawBody.trim()
    if ((trimmed === "" && !staged) || uploading || sendInFlight.current) {
      return
    }
    const snapshot = editorRef.current?.getSnapshot() ?? null
    const notes = new Set(
      contexts.flatMap(({ note }) =>
        note && !trimmed.includes(note) ? [note] : [],
      ),
    )
    const messageBody = [trimmed, ...notes, ...contexts.map(quoteContext)]
      .filter(Boolean)
      .join("\n\n")
    const sentAttachments = attachments
    const sentFileIds = [...fileIds]
    sendInFlight.current = true
    setSending(true)
    setComposerError(null)
    const mentionedAgentIds = extractMentionedAgentIds(
      trimmed,
      activeAgents,
      activeMemberIds,
      leadAgent?.id,
    )
    try {
      const name = contextId ? undefined : /^\/(\S+)/.exec(trimmed)?.[1]
      const local = name && clientCommands.get(name)
      if (local) {
        editorRef.current?.clear()
        setBody("")
        setBefore("")
        setDismissedSlashQuery(null)
        await local.run({
          args: trimmed.slice(local.name.length + 1).trim(),
          workspaceId: workspaceId || null,
          channelId: channelId || null,
          threadId: threadId || null,
        })
        return
      }
      // Wait for discovery before routing even a pasted, immediately sent command.
      const request = commandRequest.current
      if (name && !request) throw new Error(t.connectPrompt)
      const commands = name && request ? await request : []
      if (request !== commandRequest.current) return
      if (name && (editorRef.current?.getText() ?? body) !== rawBody) return
      const command = commands.find((entry) => entry.name === name)
      if (draftMode && !command) {
        if (!onSubmitDraft) throw new Error(t.requestFailed)
        await onSubmitDraft({
          body: messageBody,
          files: sentAttachments.map((a) => a.file),
          mentionedAgentIds,
          accessLevel: effectiveAccessLevel,
          modelId: modelSelect?.currentValue,
          thoughtLevel: thoughtLevelSelect?.currentValue,
        })
      }
      const attachmentArtifactIds = [
        ...sentFileIds,
        ...sentAttachments.flatMap((a) => (a.artifactId ? [a.artifactId] : [])),
      ]
      editorRef.current?.clear()
      setBody("")
      setBefore("")
      setFileIds(new Set())
      setDismissedQuery(null)
      setDismissedSlashQuery(null)
      setAttachments((current) =>
        current.filter((a) => !sentAttachments.includes(a) || a.contextId),
      )
      if (command) {
        const result = await client.call<{
          ok: boolean
          text?: string
          card?: CommandResultMessage["card"]
          error?: string
        }>("commands.execute", {
          name: command.name,
          args: trimmed.slice(command.name.length + 1).trim(),
          channelId,
          threadId: threadId || undefined,
          workspaceId,
        })
        if (stores.daemon.getSnapshot().endpoint?.url !== endpoint) return
        if (result.ok === false || result.error) {
          toast.show({ title: result.error || t.requestFailed, tone: "fail" })
          return
        }
        const body =
          result.text || JSON.stringify(result.card?.payload, null, 2) || t.done
        if (!threadId) {
          toast.show({ title: body, tone: "done" })
          return
        }
        const sequence = stores.message
          .getSnapshot()
          .reduce(
            (last, m) =>
              m.threadId === threadId ? Math.max(last, m.sequence) : last,
            0,
          )
        const message: CommandResultMessage = {
          id: `local-command-${++commandResultId}`,
          threadId,
          sequence,
          authorType: "system",
          authorLabel: `/${command.name}`,
          body,
          hopCount: 0,
          createdAt: new Date().toISOString(),
          card: result.card ?? {
            kind: "command",
            name: command.name,
            payload: result.text,
          },
        }
        stores.commandResult.set((items) => [...items, message])
        return
      }
      if (!draftMode)
        await client.call("channels.postHumanMessage", {
          threadId,
          body: messageBody,
          mode: running ? "steer" : "queue",
          ...(mentionedAgentIds.length > 0 ? { mentionedAgentIds } : {}),
          ...(attachmentArtifactIds.length ? { attachmentArtifactIds } : {}),
        })
      if (contexts.length) {
        setContexts((current) => current.filter((c) => !contexts.includes(c)))
        setAttachments((current) =>
          current.filter((a) => !sentAttachments.includes(a)),
        )
      }
      return true
    } catch (cause) {
      if (draftMode || (editorRef.current?.getText() ?? "").trim() === "") {
        if (snapshot) {
          editorRef.current?.restoreSnapshot(snapshot)
        } else {
          editorRef.current?.setText(rawBody)
        }
        setBody(rawBody)
        setFileIds(new Set(sentFileIds))
        setAttachments((current) =>
          !draftMode && current.length
            ? [
                ...current,
                ...sentAttachments.filter((a) => !current.includes(a)),
              ]
            : sentAttachments,
        )
      }
      setComposerError(
        cause instanceof Error && cause.message.trim().length > 0
          ? cause.message
          : t.requestFailed,
      )
    } finally {
      sendInFlight.current = false
      setSending(false)
    }
  }

  function onComposerKeyDown(event: KeyboardEvent) {
    // CJK IME guard (Red Line #6): an IME selection Enter must never
    // pick a mention or submit the message.
    if (isImeCompositionKey(event)) {
      return
    }
    if (mentionCandidates.length > 0) {
      if (event.key === "ArrowDown") {
        event.preventDefault()
        setMentionIndex((i) => (i + 1) % mentionCandidates.length)
        return
      }
      if (event.key === "ArrowUp") {
        event.preventDefault()
        setMentionIndex(
          (i) => (i - 1 + mentionCandidates.length) % mentionCandidates.length,
        )
        return
      }
      if (event.key === "Enter" || event.key === "Tab") {
        event.preventDefault()
        const selected =
          mentionCandidates[
            Math.min(mentionIndex, mentionCandidates.length - 1)
          ] ?? mentionCandidates[0]
        if (selected) {
          applyMention(selected)
        }
        return
      }
      if (event.key === "Escape") {
        event.preventDefault()
        setDismissedQuery(mentionQuery)
        return
      }
    }
    if (slashCandidates.length > 0) {
      if (event.key === "ArrowDown") {
        event.preventDefault()
        setSlashIndex((i) => (i + 1) % slashCandidates.length)
        return
      }
      if (event.key === "ArrowUp") {
        event.preventDefault()
        setSlashIndex(
          (i) => (i - 1 + slashCandidates.length) % slashCandidates.length,
        )
        return
      }
      if (event.key === "Enter" || event.key === "Tab") {
        event.preventDefault()
        const selected =
          slashCandidates[Math.min(slashIndex, slashCandidates.length - 1)] ??
          slashCandidates[0]
        if (selected) {
          applySlashCommand(selected)
        }
        return
      }
      if (event.key === "Escape") {
        event.preventDefault()
        setDismissedSlashQuery(slashQuery)
        return
      }
    }
    if (
      event.key === "Enter" &&
      (preferences.sendKey === "mod-enter"
        ? event.metaKey || event.ctrlKey
        : !event.shiftKey)
    ) {
      event.preventDefault()
      void submit()
    }
  }

  function removeAttachment(id: string) {
    setComposerError(null)
    setAttachments((prev) => prev.filter((a) => a.id !== id))
  }

  const uploadFile = useCallback(
    async (file: File, contextId?: string, direct = false) => {
      const id =
        typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
          ? crypto.randomUUID()
          : `att_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`
      setAttachments((prev) => [...prev, { id, file, contextId }])
      if (draftMode) return id
      try {
        const artifact = await client.uploadAttachment(file, {
          workspaceId,
          threadId,
          kind: file.type.startsWith("image/") ? "image" : "file",
          label: file.name,
          filename: file.name,
        })
        if (!mountedRef.current) return
        const complete = () =>
          setAttachments((prev) =>
            contextId || file.type.startsWith("image/")
              ? prev.map((a) =>
                  a.id === id ? { ...a, artifactId: artifact.id } : a,
                )
              : prev.filter((a) => a.id !== id),
          )
        if (direct) flushSync(complete)
        else complete()
        if (!contextId && !file.type.startsWith("image/")) {
          const path =
            (file as File & { path?: string }).path || artifact.uri || file.name
          editorRef.current?.insertChip({
            kind: "file",
            id,
            label: file.name,
            path,
            token: artifact.uri || path,
            artifactId: artifact.id,
          })
        }
        return id
      } catch (cause) {
        setComposerError(
          cause instanceof Error && cause.message.trim().length > 0
            ? cause.message
            : t.requestFailed,
        )
        setAttachments((prev) => prev.filter((a) => a.id !== id))
      }
    },
    [client, draftMode, t.requestFailed, threadId, workspaceId],
  )

  // Read the committed draft after uploads. Removing a chip or switching
  // composers while an upload is pending must invalidate direct submission.
  const readDraft = () => ({
    text: editorRef.current?.getText() ?? body,
    contextIds: contexts.map((context) => context.id),
    attachmentIds: attachments.map((attachment) => attachment.id),
    fileIds,
    workspaceId,
    threadId,
    submit,
  })
  const currentDraft = useRef<typeof readDraft | null>(null)
  useLayoutEffect(() => {
    currentDraft.current = readDraft
    return () => {
      currentDraft.current = null
    }
  })

  useLayoutEffect(() => {
    if (isSubagent) return
    let active = true
    const unregister = ui?.actions.register(
      "composer.attachContext",
      async (payload) => {
        if (sending || sendInFlight.current || !isContextInput(payload))
          return { attached: false }
        const { target, files = [], submit: direct } = payload
        if (
          target &&
          (target.workspaceId !== workspaceId ||
            target.threadId !== (threadId || undefined))
        ) {
          return { attached: false }
        }
        const initial = direct ? currentDraft.current?.() : undefined
        const id = String(++nextContext.current)
        const stage = () => {
          setComposerError(null)
          setContexts((current) => [...current, draftContext(id, payload)])
          return files.map((file) => uploadFile(file, id, direct))
        }
        if (!direct) {
          stage()
          editorRef.current?.focus()
          return { attached: true }
        }
        const ids = await Promise.all(flushSync(stage))
        const current = currentDraft.current?.()
        if (
          !active ||
          !initial ||
          !current ||
          current.workspaceId !== initial.workspaceId ||
          current.threadId !== initial.threadId ||
          !current.contextIds.includes(id)
        ) {
          setContexts((prev) => prev.filter((context) => context.id !== id))
          setAttachments((prev) => prev.filter((a) => a.contextId !== id))
          return { attached: false, submitted: false }
        }
        const expectedContexts = [...initial.contextIds, id]
        const expectedAttachments = [...initial.attachmentIds, ...ids]
        const unchanged =
          current.text === initial.text &&
          current.contextIds.length === expectedContexts.length &&
          current.contextIds.every(
            (value, i) => value === expectedContexts[i],
          ) &&
          current.attachmentIds.length === expectedAttachments.length &&
          current.attachmentIds.every(
            (value, i) => value === expectedAttachments[i],
          ) &&
          current.fileIds.size === initial.fileIds.size &&
          [...initial.fileIds].every((value) => current.fileIds.has(value))
        const submitted = unchanged && (await current.submit(id, ids)) === true
        return { attached: true, submitted }
      },
    )
    return () => {
      active = false
      unregister?.()
    }
  }, [isSubagent, sending, ui, uploadFile, workspaceId, threadId])

  function intake(files: File[]) {
    setComposerError(null)
    for (const file of files) void uploadFile(file)
  }
  const accessSelect = {
    currentValue: effectiveAccessLevel,
    options: accessOptions,
    disabled: !draftMode && !targetAgent,
  }
  const permissionsChip = (
    <ComposerPermissionsChip
      accessSelect={accessSelect}
      compact={!draftMode && compact}
      strip={draftMode}
      onAccessChange={handleAccessLevelChange}
    />
  )
  const locationLabel = worktreePath
    ? `wt/${worktreePath.split("/").pop()}`
    : workspacePath
      ? (workspacePath.split("/").pop() ?? workspacePath)
      : null

  return (
    <div
      inert={draftMode && sending}
      className={`relative shrink-0 ${
        draftMode ? "w-full" : compact ? "px-3 pb-3" : "px-5 pb-4"
      }`}
    >
      <div
        className={`mx-auto flex w-full flex-col ${compact ? "max-w-full" : ""}`}
        style={{
          maxWidth: compact
            ? undefined
            : `${streamWidth === "full" ? 720 : Math.min(streamWidth, 720)}px`,
        }}
      >
        {activeDelegatedTasks.length > 0 && latestActiveTask ? (
          <button
            className="relative z-0 mx-3 -mb-2.5 flex cursor-pointer items-center gap-1.5 rounded-t-[12px] border border-b-0 border-hairline bg-tray px-3 pt-1.5 pb-3.5 text-[12px] text-ink-secondary transition-colors hover:text-ink-primary motion-reduce:transition-none"
            data-testid="running-subagents-pill"
            onClick={() => {
              const taskWorktree = latestActiveTask.worktreeId
                ? worktrees.find((wt) => wt.id === latestActiveTask.worktreeId)
                : undefined
              setInspector({
                kind: "subagent",
                taskId: latestActiveTask.id,
                childThreadId: latestActiveTask.childThreadId,
                parentThreadId: latestActiveTask.parentThreadId,
                title: latestActiveTask.title,
                workspaceId: latestActiveTask.workspaceId,
                channelId,
                ...(taskWorktree?.path
                  ? { worktreePath: taskWorktree.path }
                  : {}),
              })
            }}
            type="button"
          >
            <span
              aria-hidden
              className="h-1.5 w-1.5 shrink-0 motion-safe:animate-[heph-pulse_1.6s_ease-in-out_infinite] rounded-full"
              style={{
                background:
                  hasWaitingQuestion || hasWaitingChildGate
                    ? "var(--status-warn-dot)"
                    : "var(--status-run-dot)",
              }}
            />
            <span>{t.subagentsRunning(activeDelegatedTasks.length)}</span>
          </button>
        ) : null}

        <fieldset
          data-testid="composer-dropzone"
          onDragEnter={(event) => {
            if (
              event.dataTransfer.types?.includes("Files") ||
              event.dataTransfer.files?.length
            ) {
              event.preventDefault()
              setDragging(true)
            }
          }}
          onDragOver={(event) => {
            if (
              event.dataTransfer.types?.includes("Files") ||
              event.dataTransfer.files?.length
            ) {
              event.preventDefault()
              event.dataTransfer.dropEffect = "copy"
              setDragging(true)
            }
          }}
          onDragLeave={(event) => {
            if (
              event.relatedTarget instanceof Node &&
              event.currentTarget.contains(event.relatedTarget)
            )
              return
            setDragging(false)
          }}
          onDrop={(event) => {
            setDragging(false)
            if (!event.dataTransfer.files?.length) return
            event.preventDefault()
            intake(Array.from(event.dataTransfer.files))
          }}
          className="relative z-10 min-w-0 rounded-[18px] border border-hairline bg-surface shadow-[0_1px_2px_light-dark(rgba(0,0,0,0.04),rgba(0,0,0,0.28)),0_10px_28px_-12px_light-dark(rgba(0,0,0,0.12),rgba(0,0,0,0.55)),inset_0_1px_0_light-dark(rgba(255,255,255,0.85),rgba(255,255,255,0.06))] transition-[box-shadow,border-color] duration-[var(--t-fast)] focus-within:border-border-strong focus-within:shadow-[0_0_0_1px_var(--focus-ring),0_12px_30px_-12px_light-dark(rgba(0,0,0,0.14),rgba(0,0,0,0.6)),inset_0_1px_0_light-dark(rgba(255,255,255,0.9),rgba(255,255,255,0.08))] motion-reduce:transition-none"
        >
          {dragging && (
            <div className="pointer-events-none absolute inset-0 z-40 grid place-items-center rounded-[var(--r-composer)] border border-dashed border-accent bg-accent-soft/90 text-sm text-accent-text">
              {t.dropFilesHint}
            </div>
          )}
          {mentionCandidates.length > 0 ? (
            <div
              className={menuSurface}
              data-testid="mention-menu"
              role="listbox"
            >
              {agentMentions.length > 0 ? (
                <>
                  <div className={menuHeading}>{t.agents}</div>
                  {agentMentions.map((mention, index) => {
                    const selected =
                      index ===
                      Math.min(mentionIndex, mentionCandidates.length - 1)
                    return (
                      <button
                        aria-selected={selected}
                        className={`flex w-full cursor-pointer items-center justify-between rounded-[7px] px-2.5 py-1.5 text-left text-[13px] transition-colors ${
                          selected
                            ? "bg-hover text-ink-primary"
                            : "text-ink-secondary hover:bg-hover hover:text-ink-primary"
                        }`}
                        key={`agent:${mention.id}`}
                        onClick={() => applyMention(mention)}
                        onMouseEnter={() => setMentionIndex(index)}
                        role="option"
                        type="button"
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          <AgentAvatar
                            avatar={mention.avatar}
                            name={mention.label}
                            providerId={mention.providerId}
                            ringBg="var(--bg-surface)"
                            size="sm"
                          />
                          <span className="truncate font-medium text-ink-primary">
                            {mention.label}
                          </span>
                        </span>
                        <span className="shrink-0 text-[12px] text-ink-secondary">
                          {mention.permissionPolicy === "readonly"
                            ? t.accessReadonly
                            : mention.description || mention.providerId}
                        </span>
                      </button>
                    )
                  })}
                </>
              ) : null}
              {fileMentions.length > 0 ? (
                <>
                  <div className={menuHeading}>{t.files}</div>
                  {fileMentions.map((mention, offset) => {
                    const dir = mention.label
                      .slice(0, -mention.name.length)
                      .replace(/[\\/]$/, "")
                    const index = agentMentions.length + offset
                    const selected =
                      index ===
                      Math.min(mentionIndex, mentionCandidates.length - 1)
                    return (
                      <button
                        aria-selected={selected}
                        className={`flex w-full cursor-pointer items-center justify-between gap-2 rounded-[7px] px-2.5 py-1.5 text-left text-[12.5px] transition-colors ${
                          selected
                            ? "bg-hover text-ink-primary"
                            : "text-ink-secondary hover:bg-hover hover:text-ink-primary"
                        }`}
                        key={`file:${mention.id}`}
                        onClick={() => applyMention(mention)}
                        onMouseEnter={() => setMentionIndex(index)}
                        role="option"
                        type="button"
                      >
                        <span className="truncate font-mono text-ink-primary">
                          {mention.name}
                        </span>
                        {dir && (
                          <span className="truncate text-[12px] text-ink-secondary">
                            {dir}
                          </span>
                        )}
                      </button>
                    )
                  })}
                </>
              ) : null}
            </div>
          ) : slashCandidates.length > 0 ? (
            <div
              className={menuSurface}
              data-testid="slash-menu"
              role="listbox"
            >
              {slashCandidates.map((cmd, index) => {
                const selected =
                  index === Math.min(slashIndex, slashCandidates.length - 1)
                return (
                  <Fragment key={`${cmd.source}:${cmd.name}`}>
                    {slashCandidates[index - 1]?.source !== cmd.source && (
                      <div className={menuHeading}>{cmd.group}</div>
                    )}
                    <button
                      aria-selected={selected}
                      className={`flex w-full cursor-pointer items-center justify-between gap-2 rounded-[7px] px-2.5 py-1.5 text-left text-[13px] transition-colors ${
                        selected
                          ? "bg-hover text-ink-primary"
                          : "text-ink-secondary hover:bg-hover hover:text-ink-primary"
                      }`}
                      ref={
                        selected
                          ? (node) =>
                              node?.scrollIntoView?.({ block: "nearest" })
                          : undefined
                      }
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => applySlashCommand(cmd)}
                      onMouseEnter={() => setSlashIndex(index)}
                      role="option"
                      type="button"
                    >
                      <span className="shrink-0 font-mono font-medium text-ink-primary">
                        /{cmd.name}
                      </span>
                      {cmd.description ? (
                        <span className="truncate text-[12px] text-ink-secondary">
                          {cmd.description}
                        </span>
                      ) : null}
                    </button>
                  </Fragment>
                )
              })}
            </div>
          ) : null}

          <div
            className={`flex flex-col ${
              compact ? "gap-2 px-3 pb-2 pt-2.5" : "gap-2 px-3.5 pb-2.5 pt-3"
            }`}
          >
            {contexts.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {contexts.map((context) => (
                  <ComposerContextChip
                    key={context.id}
                    context={context}
                    image={images.find((a) => a.contextId === context.id)?.file}
                    disabled={sending}
                    onRemove={() => {
                      setComposerError(null)
                      const { id } = context
                      setContexts((current) =>
                        current.filter((c) => c.id !== id),
                      )
                      setAttachments((current) =>
                        current.filter((a) => a.contextId !== id),
                      )
                    }}
                  />
                ))}
              </div>
            )}
            {attachments
              .filter(
                (a) =>
                  (draftMode || a.contextId) &&
                  !a.file.type.startsWith("image/"),
              )
              .map(({ file, id }) => (
                <button
                  type="button"
                  className="w-fit max-w-full truncate rounded-md bg-subtle px-2 text-xs"
                  key={id}
                  title={t.removeAttachment}
                  onClick={() => removeAttachment(id)}
                >
                  {file.name} ×
                </button>
              ))}
            <ComposerImageThumbnails
              images={images.filter(
                (image) => !contexts.some((c) => c.id === image.contextId),
              )}
              onRemove={removeAttachment}
            />

            {composerError !== null ? (
              <div
                className="rounded-[var(--r-sm)] bg-status-fail px-2.5 py-1.5 text-[12px] text-status-fail-fg"
                data-testid="composer-error"
                role="alert"
              >
                {composerError}
              </div>
            ) : null}

            <RichComposerEditor
              ref={editorRef}
              placeholder={placeholder ?? t.composerPlaceholder}
              onFilesChange={setFileIds}
              onChange={(text, prefix) => {
                if (text !== body) setComposerError(null)
                setBody(text)
                setBefore(prefix)
                setMentionIndex(0)
                setDismissedQuery(null)
                setSlashIndex(0)
                setDismissedSlashQuery(null)
              }}
              onKeyDown={onComposerKeyDown}
              onPaste={intake}
            />

            <div className="flex min-w-0 items-center justify-between gap-2 pt-0.5">
              <div className="flex min-w-0 items-center gap-1">
                <button
                  aria-label={t.attachFile}
                  className="inline-flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-[7px] text-ink-primary/75 transition-colors hover:bg-hover hover:text-ink-primary"
                  onClick={() => fileInputRef.current?.click()}
                  title={t.attachFile}
                  type="button"
                >
                  <Plus
                    aria-hidden
                    className="shrink-0"
                    size={16}
                    strokeWidth={1.75}
                  />
                </button>
                {uploading ? (
                  <span className="px-1 text-[11px] text-ink-muted">…</span>
                ) : null}
                {actions.map((action) => (
                  <SlotMount inline key={action.id} mount={action.mount} />
                ))}
              </div>

              <div className="flex min-w-0 items-center justify-end gap-1">
                <ComposerOptionsPopover
                  providerId={targetAgent?.providerId ?? draftProviderId}
                  compact={compact}
                  accessSelect={accessSelect}
                  onAccessChange={handleAccessLevelChange}
                  modelSelect={modelSelect}
                  thoughtLevelSelect={thoughtLevelSelect}
                  modeSelect={draftMode ? null : modeSelect}
                  readonlyMode={targetAgent?.permissionPolicy === "readonly"}
                  onModelChange={handleModelChange}
                  onThoughtLevelChange={handleThoughtLevelChange}
                  onModeChange={handleModeChange}
                />
                {!draftMode && effectiveAccessLevel !== readDefaultAccessLevel()
                  ? permissionsChip
                  : null}
                {showStop ? (
                  <button
                    type="button"
                    aria-label={t.stopTurn}
                    title={t.stopTurn}
                    data-testid="composer-stop"
                    className="inline-flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-full bg-status-fail text-status-fail-fg transition-colors hover:bg-[var(--status-fail-bg-hover)] motion-reduce:transition-none"
                    onClick={() => {
                      void client
                        .call("channels.stopThread", { threadId })
                        .catch(() =>
                          toast.show({ title: t.requestFailed, tone: "fail" }),
                        )
                    }}
                  >
                    <Square aria-hidden size={12} fill="currentColor" />
                  </button>
                ) : (
                  <button
                    aria-label={t.send}
                    title={t.send}
                    className={`inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full transition-colors motion-reduce:transition-none duration-[var(--t-fast)] ${
                      canSend
                        ? "cursor-pointer bg-accent text-accent-fg shadow-[inset_0_1px_0_rgba(255,255,255,0.14),0_1px_2px_rgba(0,0,0,0.10)] hover:bg-accent-hover"
                        : "cursor-not-allowed bg-subtle text-ink-muted shadow-none"
                    }`}
                    data-testid="composer-send"
                    disabled={!canSend}
                    onClick={() => {
                      void submit()
                    }}
                    type="button"
                  >
                    <ArrowUp
                      aria-hidden
                      className="shrink-0"
                      size={15}
                      strokeWidth={1.75}
                    />
                  </button>
                )}
              </div>
            </div>
          </div>
        </fieldset>
        {draftMode || (worktreePath && locationLabel) ? (
          <div className="flex items-center justify-between gap-2 px-2.5 pt-1.5 text-[12px] text-ink-muted">
            {!draftMode && worktreePath && locationLabel ? (
              <button
                title={worktreePath}
                className="inline-flex min-w-0 cursor-pointer items-center gap-1.5 transition-colors hover:text-ink-primary"
                onClick={() =>
                  openDiff({
                    worktreePath,
                    title: locationLabel,
                    threadId,
                    workspaceId,
                    channelId,
                  })
                }
                type="button"
              >
                <Folder
                  aria-hidden
                  className="shrink-0"
                  size={15}
                  strokeWidth={1.75}
                />
                <span className="truncate">
                  <strong className="font-mono font-medium">
                    {locationLabel}
                  </strong>
                </span>
              </button>
            ) : (
              <>
                {draftFooterSlot}
                {permissionsChip}
              </>
            )}
          </div>
        ) : null}

        <input
          multiple
          hidden
          onChange={(event) => {
            intake(Array.from(event.target.files ?? []))
            event.target.value = ""
          }}
          ref={fileInputRef}
          type="file"
        />
      </div>
    </div>
  )
}
