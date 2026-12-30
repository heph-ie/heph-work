import {
  isAgentAvailable,
  isProjectAllowedForBot,
  isProjectWorkspace,
} from "@heph/protocol"
import { isImeCompositionKey, Select, type SelectOption } from "@heph/ui"
import {
  ArrowUp,
  Eye,
  GitBranch,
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
import { resolveAgentIdentity } from "../lib/agent-identity.js"
import { getDesktopBridge } from "../lib/desktop.js"
import {
  ACCESS_LEVELS,
  type AccessLevel,
  readDefaultAccessLevel,
} from "../lib/permissions.js"
import { engineLabel } from "../lib/project-helpers.js"
import {
  dispatchInsertComposerQuote,
  HEPH_INSERT_COMPOSER_QUOTE_EVENT,
} from "../lib/ui-events.js"
import type { EnginePreset } from "../lib/useEngineIds.js"
import { useStopExecution } from "../lib/useStopExecution.js"
import { useThreadActivity } from "../lib/useThreadActivity.js"
import { useWorktreeInspection } from "../lib/useWorktreeInspection.js"
import { AgentAvatar } from "../primitives/AgentAvatar.js"
import { AgentIcon } from "../primitives/AgentIcon.js"
import { BackgroundStrip } from "./BackgroundStrip.js"
import { ComposerContextChip } from "./ComposerContextChip.js"
import { ComposerImageThumbnails } from "./ComposerImageThumbnails.js"
import {
  ComposerOptionsPopover,
  ComposerPermissionsChip,
} from "./ComposerOptionsPopover.js"
import { ComposerOptionRow } from "./composer/ComposerOptionRow.js"
import {
  acceptsDrop,
  composeMessage,
  draftContext,
  isContextInput,
  readDroppedText,
  workspaceFileType,
} from "./composer/composer-content.js"
import { executeCommand } from "./composer/execute-command.js"
import { candidateId } from "./composer/useComposerMenuState.js"
import { QueueStrip } from "./QueueStrip.js"
import {
  type ComposerMentions,
  RichComposerEditor,
} from "./RichComposerEditor.js"
import { SlotMount } from "./SlotMount.js"

const menuSurface =
  "absolute bottom-full left-0 right-0 z-30 mb-2 rounded-card border border-hairline bg-surface p-1 shadow-popover max-h-[260px] overflow-y-auto"
const menuHeading = "px-2.5 pb-0.5 pt-1 text-caption font-medium text-ink-muted"

import { targetMismatch } from "../lib/resource-registry.js"
import {
  type MentionCandidate,
  mentionSection,
  type SlashCandidate,
  useComposerAutocomplete,
} from "./composer/useComposerAutocomplete.js"
import {
  type FirstMessageRetry,
  useComposerDraft,
} from "./composer/useComposerDraft.js"
import { useComposerSessionMeta } from "./composer/useComposerSessionMeta.js"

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

let nextContextId = 0

export interface DraftSubmitPayload extends ComposerMentions {
  recover: (message: string, first: FirstMessageRetry) => void
  requestId: string
  body: string
  files: File[]
  accessLevel: AccessLevel
  modelId?: string
  configOptions?: Record<string, string>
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
  draftAccessLocked,
  onSubmitDraft,
  onSend,
  draftFooterSlot,
  draftEngine,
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
  draftMode?: boolean
  draftAccessLocked?: AccessLevel
  onSend?: () => void
  onSubmitDraft?: (payload: DraftSubmitPayload) => Promise<void>
  draftFooterSlot?: ReactNode
  draftEngine?: EnginePreset
  placeholder?: string
  compact?: boolean
}) {
  const app = useApp()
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
  } = app
  const actions = useUiSlots(ui, "composerAction")
  const agents = useStore(stores.agent)
  const memberSessions = useStore(stores.memberSession)
  const activity = useThreadActivity(threadId)
  const [backgroundOpen, setBackgroundOpen] = useState(false)
  const worktrees = useStore(stores.worktree)
  const turns = useStore(stores.turn)
  const activeTurn = turns.find(
    (turn) =>
      turn.threadId === threadId &&
      (turn.status === "running" || turn.status === "waiting_gate"),
  )

  const {
    editorRef,
    getUploadEditor,
    body,
    setBody,
    fileIds,
    setChips,
    attachments,
    setAttachments,
    contexts,
    setContexts,
    composerError,
    setComposerError,
    visit,
    generation,
    deliveryChoice,
    setProjectId,
    sending,
    hasPendingSend,
    beginSend,
    captureDraft,
    restoreDraft,
    recoveryError,
    dismissRecovery,
    restoreQueueEdit,
    recoveredEdit,
    takeRecoveredEdit,
    noteTurn,
    setNoteTurn,
  } = useComposerDraft(workspaceId, threadId, draftMode, activeTurn?.id)
  const workspaces = useStore(stores.workspace)
  const home = workspaces.find(
    (item) => item.id === workspaceId && item.kind === "bot_home",
  )
  const homeBot = home && agents.find((agent) => agent.id === home.botAgentId)
  const projects = useMemo(() => {
    if (home && !draftMode && !isSubagent)
      return workspaces.filter(
        (ws) =>
          isProjectWorkspace(ws) && isProjectAllowedForBot(homeBot, ws.id),
      )
  }, [workspaces, home, homeBot, draftMode, isSubagent])
  const defaultProjectId = homeBot?.botConfig?.defaultWorkspaceId
  // An empty string records an explicit clear for this draft.
  const defaultProject = projects?.find((item) => item.id === defaultProjectId)
  const targetWorkspaceId =
    deliveryChoice.projectId === undefined
      ? defaultProject?.id
      : projects?.find((item) => item.id === deliveryChoice.projectId)?.id
  useEffect(() => {
    if (projects && deliveryChoice.projectId && !targetWorkspaceId)
      setProjectId("")
  }, [projects, deliveryChoice.projectId, targetWorkspaceId, setProjectId])
  const dragDepth = useRef(0)
  const [readingFiles, setReadingFiles] = useState(0)
  const [dragging, setDragging] = useState(false)
  const fileInputRef = useRef<HTMLInputElement>(null)
  useEffect(() => {
    function appendQuote({
      detail: { text, threadId: target },
    }: WindowEventMap[typeof HEPH_INSERT_COMPOSER_QUOTE_EVENT]) {
      const editor = editorRef.current
      if (!editor || !text) return
      if (target ? target !== threadId : isSubagent) return
      editor.appendText(text)
      editor.focus()
    }
    window.addEventListener(HEPH_INSERT_COMPOSER_QUOTE_EVENT, appendQuote)
    const unregister = !isSubagent
      ? ui?.actions.register("composer.insertText", (payload) => {
          const text =
            payload && typeof payload === "object" && "text" in payload
              ? payload.text
              : payload
          if (typeof text !== "string" || !text || !editorRef.current) return
          dispatchInsertComposerQuote(text)
          return { inserted: true }
        })
      : undefined
    return () => {
      unregister?.()
      window.removeEventListener(HEPH_INSERT_COMPOSER_QUOTE_EVENT, appendQuote)
    }
  }, [isSubagent, ui, editorRef, threadId])

  const uploading =
    sending ||
    readingFiles > 0 ||
    (!draftMode && attachments.some((a) => !a.artifactId))
  const staged = contexts.length > 0 || attachments.length > 0
  const { stop, stopping, stopTitle, canStop } = useStopExecution(threadId)
  const showStop = !draftMode && !isSubagent && (canStop || stopping)
  const [hasMentions, setHasMentions] = useState(false)
  const plainText =
    !hasMentions && !staged && !attachments.length && !fileIds.size
  const note = noteTurn !== undefined
  const noteExpired = note && activeTurn?.id !== noteTurn
  const noteBlocked = note && (noteExpired || !plainText)
  const canSend = (body.trim() !== "" || staged) && !uploading && !noteBlocked
  const deliveryMode = note ? "note" : activeTurn ? "queue" : "auto"
  const sendLabel = note ? t.pullNote : activeTurn ? t.queueMessage : t.send

  useEffect(
    () =>
      client.subscribeEvents?.((event) => {
        if (event.type !== "delivery.updated") return
        const { delivery } = event.payload
        if (delivery.kind !== "note" || delivery.threadId !== threadId) return
        if (delivery.status === "fetched") toast.show({ title: t.noteFetched })
        if (delivery.status === "expired")
          toast.show({ title: t.noteExpired, tone: "warn" })
      }),
    [client, threadId, toast, t],
  )
  const images = attachments
    .filter((a) => a.file.type.startsWith("image/"))
    .map((a) => ({ ...a, uploading: !draftMode && !a.artifactId }))
  const activeAgents = useMemo(
    () => agents.filter((agent) => isAgentAvailable(agent, workspaceId)),
    [agents, workspaceId],
  )
  // Session metadata stays pinned to the Lead, including when delegating.
  const targetAgent = leadAgentId
    ? activeAgents.find((a) => a.id === leadAgentId)
    : draftMode
      ? undefined
      : activeAgents.find((a) => memberAgentIds.includes(a.id))

  const running = memberSessions.some(
    (session) =>
      session.threadId === threadId &&
      (session.status === "running" || session.status === "waiting_gate"),
  )

  const latestActiveTask = activity.activeTasks
    .toSorted((a, b) => a.createdAt.localeCompare(b.createdAt))
    .at(-1)

  const {
    probeError,
    retryProbe,
    availableCommands,
    modelSelect,
    modeSelect,
    thoughtLevelSelect,
    accessCeiling,
    effectiveAccessLevel,
    handleAccessLevelChange,
    handleModelChange,
    handleThoughtLevelChange,
    handleModeChange,
  } = useComposerSessionMeta({
    threadId,
    workspaceId,
    workspacePath,
    draftMode,
    draftAccessLocked,
    draftCandidateKey: draftMode ? leadAgentId : undefined,
    draftEngine,
    targetAgent,
    running,
    setComposerError,
  })
  const {
    clientCommands,
    endpoint,
    commandRequest,
    mentionCandidates,
    slashCandidates,
    menu,
    setBefore,
    handleCompletionKey,
  } = useComposerAutocomplete({
    activeAgents,
    threadId,
    workspaceId,
    availableCommands,
  })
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

  function applyMention(mention: MentionCandidate) {
    editorRef.current?.replaceQueryBeforeCaret("@", {
      kind: mention.kind,
      id: mention.id,
      token: `@${mention.label}`,
      ...(mention.kind === "file"
        ? { label: mention.name, path: mention.label }
        : {
            label: mention.label,
            providerId: mention.providerId,
            ...(mention.kind === "agent" ? { avatar: mention.avatar } : {}),
          }),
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
      setAttachments(() => [])
      setContexts(() => [])
      setComposerError(null)
    }
    editorRef.current?.focus()
  }

  function submissionMentions() {
    const mentions =
      editorRef.current?.getMentions(leadAgentId ?? targetAgent?.id) ?? {}
    // DM and subagent deliveries always address their single lead.
    if (
      isSubagent ||
      (!draftMode &&
        stores.channel.getSnapshot().find((c) => c.id === channelId)?.kind !==
          "channel")
    )
      delete mentions.mentionedAgentIds
    return mentions
  }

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
    if ((trimmed === "" && !staged) || uploading || noteBlocked) {
      return
    }
    const mentions = submissionMentions()
    const {
      requestId,
      recover,
      confirm,
      resetNote,
      unchanged,
      executionConfig,
    } = captureDraft(rawBody, mentions, targetWorkspaceId)
    const messageBody = composeMessage(trimmed, contexts)
    const sentAttachments = attachments
    const sentFileIds = [...fileIds]
    const finishSend = beginSend(requestId, rawBody, mentions)
    if (!finishSend) return
    try {
      setComposerError(null)
      const name = contextId || note ? undefined : /^\/(\S+)/.exec(trimmed)?.[1]
      const local = name && clientCommands.get(name)
      if (local) {
        editorRef.current?.clear(true)
        const result: unknown = await local.run({
          args: trimmed.slice(local.name.length + 1).trim(),
          workspaceId: workspaceId || null,
          channelId: channelId || null,
          threadId: threadId || null,
        })
        if (
          result &&
          typeof result === "object" &&
          "ok" in result &&
          result.ok === false
        ) {
          throw new Error(
            "error" in result && typeof result.error === "string"
              ? result.error
              : t.requestFailed,
          )
        }
        return
      }
      // Wait for discovery before routing even a pasted, immediately sent command.
      const request = commandRequest.current
      if (name && !request) throw new Error(t.connectPrompt)
      const commands =
        name && request
          ? await request.catch((cause: unknown) => ({ cause }))
          : []
      const current = currentDraft.current?.()
      if (
        request !== commandRequest.current ||
        current?.visit !== visit ||
        current.deliveryMode !== deliveryMode ||
        current.deliveryChoice !== deliveryChoice ||
        current.targetWorkspaceId !== targetWorkspaceId ||
        current.activeTurnId !== activeTurn?.id ||
        current.text !== rawBody ||
        (name && !unchanged())
      )
        return
      if (!Array.isArray(commands)) throw commands.cause
      const command = commands.find((entry) => entry.name === name)
      if (draftMode && !command) {
        if (!onSubmitDraft) throw new Error(t.requestFailed)
        await onSubmitDraft({
          ...mentions,
          recover,
          requestId,
          body: messageBody,
          files: sentAttachments.map((a) => a.file),
          accessLevel: effectiveAccessLevel,
          modelId: modelSelect?.currentValue,
          configOptions: thoughtLevelSelect?.configId
            ? { [thoughtLevelSelect.configId]: thoughtLevelSelect.currentValue }
            : undefined,
        })
        if (currentDraft.current?.().visit !== visit) return true
      }
      const attachmentArtifactIds = [
        ...sentFileIds,
        ...sentAttachments.flatMap((a) => (a.artifactId ? [a.artifactId] : [])),
      ]
      if (command) {
        editorRef.current?.clear(true)
        await executeCommand(app, {
          name: command.name,
          args: trimmed.slice(command.name.length + 1).trim(),
          channelId,
          threadId,
          workspaceId,
        })
        return
      }
      editorRef.current?.clear()
      setBody("")
      setBefore("")
      setChips(new Set(), {})
      setAttachments((current) =>
        current.filter((a) => !sentAttachments.includes(a)),
      )
      if (contexts.length)
        setContexts((current) => current.filter((c) => !contexts.includes(c)))
      if (!draftMode) {
        onSend?.()
        resetNote()
        const text =
          messageBody || sentAttachments.map((a) => a.file.name).join(", ")
        const receipt = await client.call<{
          outcome: string
          delivery?: { status: string }
        }>("channels.postHumanMessage", {
          ...mentions,
          threadId,
          requestId,
          body: text,
          ...(!note && targetWorkspaceId ? { targetWorkspaceId } : {}),
          ...(executionConfig ? { executionConfig } : {}),
          deliveryMode,
          ...(note ? { expectedTurnId: noteTurn } : {}),
          ...(attachmentArtifactIds.length ? { attachmentArtifactIds } : {}),
        })
        confirm()
        const visible = currentDraft.current?.().visit === visit
        if (visible && receipt?.outcome === "queued")
          toast.show({
            title:
              receipt.delivery?.status === "paused" ? t.queuePaused : t.queued,
          })
        if (visible && receipt?.outcome === "noted")
          toast.show({ title: t.notePending })
      }
      return true
    } catch (cause) {
      recover(
        cause instanceof Error && cause.message.trim().length > 0
          ? cause.message
          : t.requestFailed,
      )
    } finally {
      finishSend()
    }
  }

  function onComposerKeyDown(event: KeyboardEvent) {
    // CJK IME guard (Red Line #6): an IME selection Enter must never
    // pick a mention or submit the message.
    if (isImeCompositionKey(event)) {
      return
    }
    if (handleCompletionKey(event, applyMention, applySlashCommand)) return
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
        const editor = getUploadEditor()
        const asChip = editor && !contextId && !file.type.startsWith("image/")
        const complete = () =>
          setAttachments((prev) =>
            !asChip
              ? prev.map((a) =>
                  a.id === id ? { ...a, artifactId: artifact.id } : a,
                )
              : prev.filter((a) => a.id !== id),
          )
        if (direct) flushSync(complete)
        else complete()
        if (asChip) {
          const path =
            (file as File & { path?: string }).path || artifact.uri || file.name
          editor.insertChip({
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
    [
      client,
      draftMode,
      t.requestFailed,
      threadId,
      workspaceId,
      getUploadEditor,
      setAttachments,
      setComposerError,
    ],
  )

  // Read the committed draft after uploads. Removing a chip or switching
  // composers while an upload is pending must invalidate direct submission.
  const readDraft = () => ({
    visit:
      generation === client.endpointGeneration &&
      stores.daemon.getSnapshot().endpoint?.url === endpoint
        ? visit
        : null,
    deliveryMode,
    deliveryChoice,
    targetWorkspaceId,
    activeTurnId: activeTurn?.id,
    text: editorRef.current?.getText() ?? body,
    contextIds: contexts.map((context) => context.id),
    attachmentIds: attachments.map((attachment) => attachment.id),
    fileIds,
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
        if (!isContextInput(payload)) return { attached: false }
        const { target, files = [], submit: direct } = payload
        if (
          target &&
          (target.workspaceId !== workspaceId ||
            target.threadId !== (threadId || undefined))
        ) {
          return targetMismatch()
        }
        if (hasPendingSend()) return { attached: false }
        const initial = direct ? currentDraft.current?.() : undefined
        const id = String(++nextContextId)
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
          current.visit !== initial.visit ||
          !current.contextIds.includes(id)
        ) {
          setContexts((prev) => prev.filter((context) => context.id !== id))
          setAttachments((prev) => prev.filter((a) => a.contextId !== id))
          return { attached: false, submitted: false }
        }
        const expectedContexts = [...initial.contextIds, id]
        const expectedAttachments = [...initial.attachmentIds, ...ids]
        const unchanged =
          current.deliveryMode === initial.deliveryMode &&
          current.deliveryChoice === initial.deliveryChoice &&
          current.targetWorkspaceId === initial.targetWorkspaceId &&
          current.activeTurnId === initial.activeTurnId &&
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
  }, [
    isSubagent,
    hasPendingSend,
    ui,
    uploadFile,
    workspaceId,
    threadId,
    editorRef,
    setAttachments,
    setContexts,
    setComposerError,
  ])

  function intake(files: File[]) {
    setComposerError(null)
    for (const file of files) void uploadFile(file)
  }
  function attachPath(path: string, content?: string) {
    const id = String(++nextContextId)
    const title = path.split(/[\\/]/).pop() || path
    const text = content ?? `@${path}`
    const context = draftContext(id, {
      kind: "file",
      title,
      subtitle: content === undefined ? path : undefined,
      text,
    })
    setComposerError(null)
    setContexts((current) =>
      current.some(
        (item) =>
          item.kind === "file" &&
          item.title === title &&
          item.subtitle === context.subtitle &&
          item.text === text,
      )
        ? current
        : [...current, context],
    )
  }

  async function dropFile(file: File) {
    if (file.type.startsWith("image/")) {
      intake([file])
      return
    }
    setReadingFiles((n) => n + 1)
    try {
      const path = getDesktopBridge()?.getPathForFile?.(file)
      if (path) return attachPath(path)
      const text = await readDroppedText(file)
      const current = currentDraft.current?.()
      if (current?.visit === visit) attachPath(file.name, text)
    } catch {
      toast.show({
        title: t.invalidDroppedText(file.name),
        tone: "warn",
      })
    } finally {
      setReadingFiles((n) => n - 1)
    }
  }

  function dropWorkspaceFile(raw: string) {
    try {
      const item = JSON.parse(raw)
      if (
        item?.workspaceId === workspaceId &&
        (!item.threadId || item.threadId === threadId) &&
        (item.kind === "dir" || item.kind === "file") &&
        typeof item.path === "string" &&
        item.path.trim() &&
        !item.path.includes("\0")
      ) {
        attachPath(item.path)
        return
      }
    } catch {
      // Other drag sources can also supply this MIME type.
    }
    toast.show({
      title: t.dropFromCurrentWorkspace,
      tone: "warn",
    })
  }

  const accessSelect = {
    currentValue: effectiveAccessLevel,
    options: accessCeiling
      ? accessOptions.slice(0, ACCESS_LEVELS.indexOf(accessCeiling) + 1)
      : accessOptions,
    disabled: draftMode ? draftAccessLocked !== undefined : !targetAgent,
  }
  const permissionsChip = (
    <ComposerPermissionsChip
      accessSelect={accessSelect}
      compact={!draftMode && compact}
      strip={draftMode}
      onAccessChange={handleAccessLevelChange}
    />
  )
  const composerRef = useRef<HTMLDivElement>(null)
  const tree = worktreePath
    ? worktrees.find(
        (item) =>
          item.workspaceId === workspaceId &&
          item.path === worktreePath &&
          item.status === "active",
      )
    : undefined
  const inspection = useWorktreeInspection(
    composerRef,
    tree ? { worktreeId: tree.id } : undefined,
    activity.latestAt,
  )
  const branch =
    inspection?.branch === undefined ? tree?.branch : inspection.branch
  const locationLabel =
    inspection?.isGit === false
      ? undefined
      : branch?.replace(/^refs\/heads\//, "")

  return (
    <div
      ref={composerRef}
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
        {!draftMode && (
          <BackgroundStrip
            threadId={threadId}
            expanded={backgroundOpen}
            onToggle={() => setBackgroundOpen((value) => !value)}
          />
        )}
        {!draftMode && (
          <QueueStrip
            key={threadId}
            threadId={threadId}
            onRestore={restoreQueueEdit}
          />
        )}
        {!draftMode && latestActiveTask ? (
          <button
            className="relative z-0 mx-3 -mb-2.5 flex cursor-pointer items-center gap-1.5 rounded-t-lg border border-b-0 border-hairline bg-tray px-3 pt-1.5 pb-3.5 text-label text-ink-secondary transition-colors hover:text-ink-primary motion-reduce:transition-none"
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
              role="img"
              aria-label={
                activity.humanGateCount
                  ? t.needsYou
                  : activity.askParentCount
                    ? t.waitingQuestion
                    : t.running
              }
              className="h-1.5 w-1.5 shrink-0 motion-safe:animate-[heph-pulse_1.6s_ease-in-out_infinite] rounded-full"
              style={{
                background:
                  activity.humanGateCount > 0
                    ? "var(--status-warn-dot)"
                    : "var(--status-run-dot)",
              }}
            />
            <span>{t.subagentsRunning(activity.activeTasks.length)}</span>
          </button>
        ) : null}

        <fieldset
          data-testid="composer-dropzone"
          onDragEnter={(event) => {
            if (!acceptsDrop(event.dataTransfer)) return
            event.preventDefault()
            dragDepth.current++
            setDragging(true)
          }}
          onDragOver={(event) => {
            if (!acceptsDrop(event.dataTransfer)) return
            event.preventDefault()
            event.dataTransfer.dropEffect = "copy"
          }}
          onDragLeave={() => {
            dragDepth.current = Math.max(0, dragDepth.current - 1)
            if (!dragDepth.current) setDragging(false)
          }}
          onDropCapture={(event) => {
            dragDepth.current = 0
            setDragging(false)
            const data = event.dataTransfer
            if (!acceptsDrop(data)) return
            // Handle before the rich editor inserts the text/plain fallback.
            event.preventDefault()
            event.stopPropagation()
            if (data.types?.includes(workspaceFileType)) {
              dropWorkspaceFile(data.getData(workspaceFileType))
              return
            }
            for (const file of Array.from(data.files)) void dropFile(file)
          }}
          className="relative z-10 min-w-0 rounded-composer-outer border border-hairline bg-surface shadow-[0_1px_2px_light-dark(rgba(0,0,0,0.04),rgba(0,0,0,0.28)),0_10px_28px_-12px_light-dark(rgba(0,0,0,0.12),rgba(0,0,0,0.55)),inset_0_1px_0_light-dark(rgba(255,255,255,0.85),rgba(255,255,255,0.06))] transition-[box-shadow,border-color] duration-[var(--t-fast)] focus-within:border-border-strong focus-within:shadow-[0_0_0_1px_var(--focus-ring),0_12px_30px_-12px_light-dark(rgba(0,0,0,0.14),rgba(0,0,0,0.6)),inset_0_1px_0_light-dark(rgba(255,255,255,0.9),rgba(255,255,255,0.08))] motion-reduce:transition-none"
        >
          {dragging && (
            <div className="pointer-events-none absolute inset-0 z-40 grid place-items-center rounded-[inherit] bg-surface/90 text-compact font-medium text-ink-secondary ring-1 ring-inset ring-accent/60">
              {t.dropFilesHint}
            </div>
          )}
          {mentionCandidates.length > 0 ? (
            <div
              id={menu.menuId}
              className={menuSurface}
              data-testid="mention-menu"
              role="listbox"
            >
              {mentionCandidates.map((mention, index) => {
                const section = mentionSection(mention)
                const brandId =
                  mention.kind === "file"
                    ? undefined
                    : resolveAgentIdentity(mention).brandId
                const hint =
                  mention.kind === "file"
                    ? mention.label
                        .slice(0, -mention.name.length)
                        .replace(/[\\/]$/, "")
                    : mention.kind === "engine"
                      ? undefined
                      : [
                          engineLabel({ id: mention.providerId }),
                          mention.model,
                          mention.permissionPolicy === "readonly" &&
                            t.accessReadonly,
                        ]
                          .filter(Boolean)
                          .join(" · ")
                return (
                  <Fragment key={candidateId(mention)}>
                    {(index === 0 ||
                      mentionSection(mentionCandidates[index - 1]) !==
                        section) && (
                      <div className={menuHeading}>{t[section]}</div>
                    )}
                    <ComposerOptionRow
                      {...menu.optionProps(mention)}
                      data-testid={`mention-${mention.kind}-${mention.id}`}
                      onClick={() => applyMention(mention)}
                    >
                      {mention.kind === "agent" && (
                        <AgentAvatar
                          kind="role"
                          avatar={mention.avatar}
                          name={mention.label}
                          providerId={brandId ?? "?"}
                          ringBg="var(--bg-surface)"
                          size="sm"
                        />
                      )}
                      {mention.kind === "engine" && (
                        <AgentIcon
                          agentId={brandId ?? "?"}
                          label={mention.label}
                          size={18}
                        />
                      )}
                      {mention.kind === "file" ? (
                        <span className="truncate font-mono text-ink-primary">
                          {mention.name}
                        </span>
                      ) : (
                        <span className="truncate font-medium text-ink-primary">
                          {mention.label}
                        </span>
                      )}
                      {hint && (
                        <span className="ml-auto max-w-1/2 truncate text-label text-ink-secondary">
                          {hint}
                        </span>
                      )}
                    </ComposerOptionRow>
                  </Fragment>
                )
              })}
            </div>
          ) : slashCandidates.length > 0 ? (
            <div
              id={menu.menuId}
              className={menuSurface}
              data-testid="slash-menu"
              role="listbox"
            >
              {slashCandidates.map((cmd, index) => {
                return (
                  <Fragment key={candidateId(cmd)}>
                    {slashCandidates[index - 1]?.source !== cmd.source && (
                      <div className={menuHeading}>{cmd.group}</div>
                    )}
                    <ComposerOptionRow
                      {...menu.optionProps(cmd)}
                      spread
                      onClick={() => applySlashCommand(cmd)}
                    >
                      <span className="shrink-0 font-mono font-medium text-ink-primary">
                        /{cmd.name}
                      </span>
                      {cmd.inputHint ? (
                        <span className="truncate font-mono text-ink-tertiary">
                          {cmd.inputHint}
                        </span>
                      ) : null}
                      {cmd.description ? (
                        <span className="truncate text-label text-ink-secondary">
                          {cmd.description}
                        </span>
                      ) : null}
                    </ComposerOptionRow>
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
                  (draftMode || a.contextId || a.artifactId) &&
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

            {recoveredEdit !== undefined && (
              <div className="flex items-center gap-2 rounded-[var(--r-sm)] bg-tray px-2.5 py-1.5 text-xs text-ink-secondary">
                <span className="min-w-0 flex-1 truncate">{recoveredEdit}</span>
                <button
                  className="cursor-pointer underline disabled:cursor-not-allowed disabled:opacity-50"
                  type="button"
                  disabled={note || uploading || !plainText || body !== ""}
                  onClick={takeRecoveredEdit}
                >
                  {t.restoreQueueEdit}
                </button>
              </div>
            )}

            {probeError && !composerError && (
              <div role="status" className="text-xs text-ink-secondary">
                {t.composerOptions} · {probeError}
                <button
                  type="button"
                  className="ml-2 underline"
                  onClick={retryProbe}
                >
                  {t.retry}
                </button>
              </div>
            )}

            {composerError !== null ? (
              <div
                className="rounded-[var(--r-sm)] bg-status-fail px-2.5 py-1.5 text-label text-status-fail-fg"
                data-testid="composer-error"
                role="alert"
              >
                {composerError}
              </div>
            ) : null}

            {restoreDraft && (
              <div className="text-xs text-ink-secondary">
                <button
                  className="cursor-pointer underline"
                  type="button"
                  title={recoveryError}
                  onClick={restoreDraft}
                >
                  {t.restoreDraft}
                </button>
                <button
                  type="button"
                  className="ml-2 cursor-pointer underline"
                  onClick={dismissRecovery}
                >
                  {t.close}
                </button>
              </div>
            )}

            <RichComposerEditor
              menuId={menu.menuId}
              activeOptionId={menu.activeOptionId}
              ref={editorRef}
              placeholder={placeholder ?? t.composerPlaceholder}
              onChipsChange={(ids, hasMentions) => {
                setChips(ids, submissionMentions())
                setHasMentions(hasMentions)
              }}
              onChange={(text, prefix) => {
                if (text !== body) setComposerError(null)
                setBody(text)
                setBefore(prefix)
              }}
              onKeyDown={onComposerKeyDown}
              onPaste={intake}
            />

            <div className="flex min-w-0 items-center justify-between gap-2 pt-0.5">
              <div className="flex min-w-0 items-center gap-1">
                <button
                  aria-label={t.attachFile}
                  className="inline-flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-option text-ink-primary/75 transition-colors hover:bg-hover hover:text-ink-primary"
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
                  <span className="px-1 text-caption text-ink-muted">…</span>
                ) : null}
                {noteBlocked && (
                  <button
                    type="button"
                    className="cursor-pointer text-xs text-ink-secondary underline"
                    title={noteExpired ? t.noteExpired : t.noteHint}
                    onClick={() => {
                      setNoteTurn(undefined)
                      setComposerError(null)
                    }}
                  >
                    {t.queueRequeue}
                  </button>
                )}
                {!draftMode && activeTurn && !noteBlocked && (
                  <Select<"queue" | "note" | "steer">
                    ariaLabel={t.delivery}
                    variant="ghost"
                    size="sm"
                    placement="top"
                    value={note ? "note" : "queue"}
                    onChange={(v) =>
                      setNoteTurn(v === "note" ? activeTurn.id : undefined)
                    }
                    options={[
                      { value: "queue", label: t.queueMessage },
                      {
                        value: "note",
                        label: t.pullNote,
                        description: t.noteHint,
                        disabled: !plainText,
                      },
                      {
                        value: "steer",
                        label: t.steer,
                        description: t.steerUnavailable,
                        disabled: true,
                      },
                    ]}
                  />
                )}
                {actions.map((action) => (
                  <SlotMount inline key={action.id} mount={action.mount} />
                ))}
              </div>

              <div className="flex min-w-0 items-center justify-end gap-1">
                <ComposerOptionsPopover
                  providerId={targetAgent?.providerId ?? draftEngine?.id}
                  compact={compact}
                  accessSelect={accessSelect}
                  onAccessChange={handleAccessLevelChange}
                  modelSelect={modelSelect}
                  thoughtLevelSelect={thoughtLevelSelect}
                  modeSelect={draftMode ? null : modeSelect}
                  readonlyMode={effectiveAccessLevel === "readonly"}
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
                    aria-label={stopTitle}
                    title={stopTitle}
                    data-testid="composer-stop"
                    className="inline-flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-full bg-status-fail text-status-fail-fg transition-colors hover:bg-[var(--status-fail-bg-hover)] motion-reduce:transition-none"
                    onClick={stop}
                    disabled={stopping}
                  >
                    {stopping ? (
                      "…"
                    ) : (
                      <Square aria-hidden size={12} fill="currentColor" />
                    )}
                  </button>
                ) : null}
                {(!showStop || canSend) && (
                  <button
                    aria-label={sendLabel}
                    title={sendLabel}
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
        {projects && homeBot?.botConfig?.projectAccess !== "none" && !note ? (
          <div className="px-2.5 pt-1.5">
            <Select
              ariaLabel={t.targetProject}
              testId="composer-project-target"
              className="max-w-full"
              triggerClassName="max-w-52 rounded-full shadow-hairline"
              placement="top"
              variant="ghost"
              size="sm"
              value={targetWorkspaceId ?? ""}
              onChange={setProjectId}
              options={[
                {
                  value: "",
                  label:
                    defaultProject ||
                    homeBot?.botConfig?.projectAccess === "selected"
                      ? t.noProject
                      : t.allProjects,
                },
                ...projects.map(({ id, name, rootPath }) => ({
                  value: id,
                  label: name,
                  description: rootPath,
                })),
              ]}
            />
          </div>
        ) : draftMode || (worktreePath && locationLabel) ? (
          <div className="flex items-center justify-between gap-2 px-2.5 pt-1.5 text-label text-ink-muted">
            {!draftMode && worktreePath && locationLabel ? (
              <button
                data-testid="composer-branch"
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
                <GitBranch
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
