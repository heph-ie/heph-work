import type { ComposerContextInput } from "@heph/plugin-sdk/client"
import { useCallback, useLayoutEffect, useMemo, useRef } from "react"
import { useApp } from "../../app-context.js"
import { useStore } from "../../hooks.js"
import { generateRequestId } from "../../rpc-client.js"
import { createStore, type WorkbenchStores } from "../../stores.js"
import type {
  ComposerMentions,
  RichComposerHandle,
} from "../RichComposerEditor.js"
import { createSendAttempts } from "./send-attempts.js"

export type DraftContext = Pick<
  ComposerContextInput,
  "title" | "subtitle" | "kind" | "text" | "note"
> & {
  id: string
}

interface UploadedAttachment {
  contextId?: string
  id: string
  file: File
  artifactId?: string
}

export interface FirstMessageRetry {
  threadId: string
  artifactIds: string[]
  executionConfig?: { model?: string; configOptions?: Record<string, string> }
}

function emptyDraft() {
  return {
    editor: null as RichComposerHandle | null,
    snapshot: null as ReturnType<RichComposerHandle["getSnapshot"]>,
    body: createStore(""),
    fileIds: createStore(new Set<string>()),
    error: createStore<string | null>(null),
    attempts: createSendAttempts(),
    mentions: createStore<ComposerMentions>({}),
    retry: null as {
      payload: string
      requestId: string
      executionConfig?: FirstMessageRetry["executionConfig"]
    } | null,
    deliveryChoice: createStore<{ turnId?: string; projectId?: string }>({}),
    queueEdits: createStore<string[]>([]),
    attachments: createStore<UploadedAttachment[]>([]),
    contexts: createStore<DraftContext[]>([]),
  }
}

// Keep private drafts in this app session only. Detached inspectors unmount
// their editor, but an in-flight upload still belongs to the original draft.
interface DraftCache {
  generation: number
  entries: Map<string, ReturnType<typeof emptyDraft>>
}
const drafts = new WeakMap<WorkbenchStores, DraftCache>()

function savedDrafts(stores: WorkbenchStores, generation: number) {
  const cache = drafts.get(stores)
  return cache?.generation === generation ? cache?.entries : undefined
}

export function useComposerDraft(
  workspaceId: string,
  threadId: string,
  draftMode: boolean,
  activeTurnId?: string,
) {
  const { stores, client } = useApp()
  const daemon = useStore(stores.daemon)
  const generation = client.endpointGeneration
  const endpoint = daemon.endpoint?.url ?? client.url
  const draftKey = (id: string, mode: boolean) =>
    JSON.stringify([endpoint, workspaceId, id, mode])
  const key = draftKey(threadId, draftMode)
  const cacheDraft = !!threadId && !draftMode
  const { draft, visit } = useMemo(
    () => ({
      draft: savedDrafts(stores, generation)?.get(key) ?? emptyDraft(),
      visit: Symbol(),
    }),
    [stores, generation, key],
  )
  const editorRef = useRef<RichComposerHandle>(null)
  const getUploadEditor = useCallback(() => draft.editor, [draft])
  const attachments = useStore(draft.attachments)
  const contexts = useStore(draft.contexts)
  const deliveryChoice = useStore(draft.deliveryChoice)
  const noteTurn = deliveryChoice.turnId
  const [recoveredEdit] = useStore(draft.queueEdits)
  const setNoteTurn = useCallback(
    (turnId?: string) => {
      if (turnId === draft.deliveryChoice.getSnapshot().turnId) return
      draft.retry = null
      draft.deliveryChoice.set((choice) => ({ ...choice, turnId }))
    },
    [draft],
  )
  const setProjectId = useCallback(
    (projectId: string) => {
      draft.retry = null
      draft.deliveryChoice.set((choice) => ({ ...choice, projectId }))
    },
    [draft],
  )
  const setAttachments = draft.attachments.set
  const setContexts = draft.contexts.set
  const body = useStore(draft.body)
  const error = useStore(draft.error)
  const fileIds = useStore(draft.fileIds)
  const mentions = useStore(draft.mentions)
  const attempts = useStore(draft.attempts.state)
  const recovery = Array.from(attempts.entries()).find(
    ([, attempt]) => attempt.status === "recoverable",
  )
  const recoverable =
    recovery?.[1].status === "recoverable" ? recovery[1] : undefined
  function setBody(text: string) {
    if (text !== draft.body.getSnapshot()) draft.retry = null
    draft.body.set(() => text)
  }
  function setChips(ids: Set<string>, mentions: ComposerMentions) {
    draft.fileIds.set(() => ids)
    draft.mentions.set(() => mentions)
  }

  const forgetEmptyDraft = useCallback(() => {
    const saved = savedDrafts(stores, generation)
    if (
      !draft.editor &&
      !draft.body.getSnapshot() &&
      draft.deliveryChoice.getSnapshot().projectId === undefined &&
      !draft.attempts.state.getSnapshot().size &&
      !draft.queueEdits.getSnapshot().length &&
      !draft.attachments.getSnapshot().length &&
      !draft.contexts.getSnapshot().length &&
      saved?.get(key) === draft
    )
      saved.delete(key)
  }, [draft, generation, key, stores])

  useLayoutEffect(() => {
    const editor = editorRef.current
    if (!editor) return
    // On Detach, the main composer can mount while the inspector is still
    // animating out. Transfer ownership before the old editor unmounts.
    if (cacheDraft) {
      const entries = savedDrafts(stores, generation) ?? new Map()
      entries.set(key, draft)
      drafts.set(stores, { generation, entries })
    }
    const snapshot = draft.editor?.getSnapshot() ?? draft.snapshot
    draft.editor = editor
    draft.snapshot = null
    if (snapshot) editor.restoreSnapshot(snapshot)
    else if (editor.getText()) editor.clear()
    return () => {
      if (draft.editor !== editor) return
      draft.editor = null
      draft.snapshot = editor.getSnapshot()
      forgetEmptyDraft()
    }
  }, [cacheDraft, draft, generation, key, stores, forgetEmptyDraft])

  // A queue edit RPC can finish after switching modes or threads. Read the
  // original draft's current mode before appending anything to its editor.
  const restoreQueueEdit = useCallback(
    (text: string) => {
      if (client.endpointGeneration !== generation) return
      const saved = savedDrafts(stores, generation)
      const target = saved?.get(key) ?? draft
      if (
        !target.editor ||
        target.deliveryChoice.getSnapshot().turnId !== undefined
      ) {
        target.queueEdits.set((edits) => [...edits, text])
        saved?.set(key, target)
        return
      }
      target.editor.appendText(text)
      target.editor.focus()
    },
    [client, draft, generation, key, stores],
  )

  function takeRecoveredEdit() {
    if (
      !draft.editor ||
      draft.editor.getText() ||
      draft.deliveryChoice.getSnapshot().turnId !== undefined
    )
      return
    const [text, ...rest] = draft.queueEdits.getSnapshot()
    if (text === undefined) return
    draft.queueEdits.set(() => rest)
    draft.editor.setText(text)
    draft.editor.focus()
  }

  const setComposerError = useCallback(
    (message: string | null) => {
      draft.error.set(() => message)
    },
    [draft],
  )

  function identity(text: string, mentions: ComposerMentions) {
    return JSON.stringify([
      text.trim(),
      mentions,
      [...fileIds],
      attachments.map((a) => a.id),
      contexts.map((c) => c.id),
    ])
  }
  function beginSend(
    requestId: string,
    text: string,
    mentions: ComposerMentions,
  ) {
    const key = identity(text, mentions)
    const note = noteTurn !== undefined
    if (draft.attempts.blocked(key, note, activeTurnId)) return
    draft.attempts.update(requestId, {
      status: "pending",
      identity: key,
      note,
      activeTurnId,
    })
    return () => {
      draft.attempts.finish(requestId)
      forgetEmptyDraft()
    }
  }

  function captureDraft(
    rawBody: string,
    mentions: ComposerMentions,
    targetWorkspaceId?: string,
  ) {
    const payload = JSON.stringify([
      rawBody,
      mentions,
      targetWorkspaceId,
      noteTurn,
      ...fileIds,
      attachments.map((attachment) => attachment.id),
      contexts.map((context) => context.id),
    ])
    const retry = draft.retry?.payload === payload ? draft.retry : null
    const requestId = retry?.requestId ?? generateRequestId()
    const snapshot = editorRef.current?.getSnapshot()
    // Plain text can be identical after replacing a delegation chip with prose.
    function unchanged() {
      return (
        JSON.stringify(snapshot) ===
        JSON.stringify(draft.editor?.getSnapshot() ?? draft.snapshot)
      )
    }
    // Remember the automatic reset separately from a later explicit choice,
    // including a switch to note and back to queue on the same turn.
    let submittedChoice = deliveryChoice
    function resetNote() {
      if (noteTurn === undefined) return
      submittedChoice = { projectId: deliveryChoice.projectId }
      draft.deliveryChoice.set(() => submittedChoice)
    }
    function recover(message: string, first?: FirstMessageRetry) {
      if (
        generation !== client.endpointGeneration ||
        (stores.daemon.getSnapshot().endpoint?.url ?? client.url) !== endpoint
      )
        return
      let target = draft
      if (first) {
        const entries = savedDrafts(stores, generation) ?? new Map()
        const threadKey = draftKey(first.threadId, false)
        target = entries.get(threadKey) ?? emptyDraft()
        entries.set(threadKey, target)
        drafts.set(stores, { generation, entries })
      }

      function applySnapshot() {
        const editor = target.editor
        if (!editor) target.snapshot = snapshot ?? null
        else if (snapshot) editor.restoreSnapshot(snapshot)
        else editor.setText(rawBody)
        target.body.set(() => rawBody)
        target.deliveryChoice.set(() => deliveryChoice)
        target.fileIds.set(() => fileIds)
        if (contexts.length)
          target.contexts.set((current) => [
            ...contexts,
            ...current.filter((c) => !contexts.includes(c)),
          ])
        target.attachments.set((current) => [
          ...attachments.map((a, i) =>
            first ? { ...a, artifactId: first.artifactIds[i] } : a,
          ),
          ...current.filter(
            (a) => !attachments.some((sent) => sent.id === a.id),
          ),
        ])
        target.retry = {
          payload,
          requestId,
          executionConfig: first?.executionConfig ?? retry?.executionConfig,
        }
        target.error.set(() => null)
      }

      const text = target.body.getSnapshot()
      const changed = first
        ? text ||
          target.attachments.getSnapshot().length ||
          target.contexts.getSnapshot().length ||
          target.deliveryChoice.getSnapshot().turnId
        : (text && (text !== rawBody || !unchanged())) ||
          target.deliveryChoice.getSnapshot() !== submittedChoice
      // Auto-fill an untouched editor for immediate retry. Keep the snapshot
      // until explicit restoration, dismissal or resubmission of that request.
      target.attempts.update(requestId, {
        status: "recoverable",
        error: message,
        restore() {
          applySnapshot()
          target.attempts.dismiss(requestId)
        },
      })
      if (!changed) applySnapshot()
      target.error.set(() => message)
    }
    function confirm() {
      if (draft.retry?.requestId === requestId) draft.retry = null
    }
    return {
      requestId,
      recover,
      confirm,
      resetNote,
      unchanged,
      executionConfig: retry?.executionConfig,
    }
  }
  return {
    visit,
    generation,
    deliveryChoice,
    setProjectId,
    sending:
      attempts.size > 0 &&
      draft.attempts.blocked(
        identity(body, mentions),
        noteTurn !== undefined,
        activeTurnId,
      ),
    hasPendingSend: draft.attempts.hasPending,
    beginSend,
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
    composerError: error,
    recoveryError: recoverable?.error,
    dismissRecovery: () => {
      if (recovery) draft.attempts.dismiss(recovery[0])
      if (error === recoverable?.error) setComposerError(null)
    },
    setComposerError,
    captureDraft,
    restoreDraft: recoverable?.restore,
    restoreQueueEdit,
    recoveredEdit,
    takeRecoveredEdit,
    noteTurn,
    setNoteTurn,
  }
}
