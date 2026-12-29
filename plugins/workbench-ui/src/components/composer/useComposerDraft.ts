import type { ComposerContextInput } from "@heph/plugin-sdk/client"
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react"
import { useApp } from "../../app-context.js"
import { useStore } from "../../hooks.js"
import { createStore, type WorkbenchStores } from "../../stores.js"
import type { RichComposerHandle } from "../RichComposerEditor.js"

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

function emptyDraft() {
  return {
    editor: null as RichComposerHandle | null,
    snapshot: null as ReturnType<RichComposerHandle["getSnapshot"]>,
    noteTurn: createStore<string | undefined>(undefined),
    queueEdits: createStore<string[]>([]),
    attachments: createStore<UploadedAttachment[]>([]),
    contexts: createStore<DraftContext[]>([]),
  }
}

// Keep private drafts in this app session only. Detached inspectors unmount
// their editor, but an in-flight upload still belongs to the original draft.
const drafts = new WeakMap<
  WorkbenchStores,
  Map<string, ReturnType<typeof emptyDraft>>
>()

export function useComposerDraft(
  workspaceId: string,
  threadId: string,
  draftMode: boolean,
) {
  const { stores, client } = useApp()
  const daemon = useStore(stores.daemon)
  const key =
    threadId && !draftMode
      ? JSON.stringify([
          daemon.endpoint?.url ?? client.url,
          workspaceId,
          threadId,
        ])
      : ""
  const draft = useMemo(
    () => drafts.get(stores)?.get(key) ?? emptyDraft(),
    [stores, key],
  )
  const editorRef = useRef<RichComposerHandle>(null)
  const getUploadEditor = useCallback(() => draft.editor, [draft])
  const attachments = useStore(draft.attachments)
  const contexts = useStore(draft.contexts)
  const noteTurn = useStore(draft.noteTurn)
  const [recoveredEdit] = useStore(draft.queueEdits)
  const setNoteTurn = useCallback(
    (turnId?: string) => draft.noteTurn.set(() => turnId),
    [draft],
  )
  const setAttachments = draft.attachments.set
  const setContexts = draft.contexts.set
  const [restoreDraft, setRestoreDraft] = useState<(() => void) | null>(null)
  const [body, setBody] = useState("")
  const [composerError, setError] = useState<string | null>(null)
  const [fileIds, setFileIds] = useState(new Set<string>())

  useLayoutEffect(() => {
    if (!key) return
    const editor = editorRef.current
    if (!editor) return
    // On Detach, the main composer can mount while the inspector is still
    // animating out. Transfer ownership before the old editor unmounts.
    const saved = drafts.get(stores) ?? new Map()
    saved.set(key, draft)
    drafts.set(stores, saved)
    const snapshot = draft.editor?.getSnapshot() ?? draft.snapshot
    draft.editor = editor
    draft.snapshot = null
    if (snapshot) editor.restoreSnapshot(snapshot)
    else if (editor.getText()) editor.clear()
    return () => {
      if (draft.editor !== editor) return
      draft.editor = null
      if (
        !editor.getText() &&
        !draft.queueEdits.getSnapshot().length &&
        !draft.attachments.getSnapshot().length &&
        !draft.contexts.getSnapshot().length
      ) {
        saved.delete(key)
        return
      }
      draft.snapshot = editor.getSnapshot()
    }
  }, [draft, key, stores])

  // A queue edit RPC can finish after switching modes or threads. Read the
  // original draft's current mode before appending anything to its editor.
  const restoreQueueEdit = useCallback(
    (text: string) => {
      const saved = drafts.get(stores)
      const target = saved?.get(key) ?? draft
      if (!target.editor || target.noteTurn.getSnapshot() !== undefined) {
        target.queueEdits.set((edits) => [...edits, text])
        saved?.set(key, target)
        return
      }
      target.editor.appendText(text)
      target.editor.focus()
    },
    [draft, key, stores],
  )

  function takeRecoveredEdit() {
    if (
      !draft.editor ||
      draft.editor.getText() ||
      draft.noteTurn.getSnapshot() !== undefined
    )
      return
    const [text, ...rest] = draft.queueEdits.getSnapshot()
    if (text === undefined) return
    draft.queueEdits.set(() => rest)
    draft.editor.setText(text)
    draft.editor.focus()
  }

  const setComposerError = useCallback((error: string | null) => {
    setRestoreDraft(null)
    setError(error)
  }, [])
  const generation = useRef({ workspaceId, threadId })
  useLayoutEffect(() => {
    generation.current = { workspaceId, threadId }
    setComposerError(null)
  }, [workspaceId, threadId, setComposerError])

  function captureDraft(rawBody: string) {
    const submittedIn = generation.current
    const snapshot = editorRef.current?.getSnapshot()
    function restore() {
      const editor = editorRef.current
      if (!editor) return
      if (snapshot) editor.restoreSnapshot(snapshot)
      else editor.setText(rawBody)
      setBody(rawBody)
      setNoteTurn(noteTurn)
      setFileIds(fileIds)
      setAttachments((current) => [
        ...current,
        ...attachments.filter((a) => !current.includes(a)),
      ])
      setComposerError(null)
    }
    return (message: string) => {
      if (submittedIn !== generation.current || !editorRef.current) return
      const text = editorRef.current?.getText()
      if (text === "") restore()
      else if (text !== rawBody) setRestoreDraft(() => restore)
      else if (
        noteTurn !== undefined &&
        draft.noteTurn.getSnapshot() === undefined
      )
        setNoteTurn(noteTurn)
      setError(message)
    }
  }
  return {
    editorRef,
    getUploadEditor,
    body,
    setBody,
    fileIds,
    setFileIds,
    attachments,
    setAttachments,
    contexts,
    setContexts,
    composerError,
    setComposerError,
    captureDraft,
    restoreDraft,
    restoreQueueEdit,
    recoveredEdit,
    takeRecoveredEdit,
    noteTurn,
    setNoteTurn,
  }
}
