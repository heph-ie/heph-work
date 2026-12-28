import { useCallback, useLayoutEffect, useRef, useState } from "react"
import type { RichComposerHandle } from "../RichComposerEditor.js"

interface UploadedAttachment {
  contextId?: string
  id: string
  file: File
  artifactId?: string
}

export function useComposerDraft(workspaceId: string, threadId: string) {
  const [restoreDraft, setRestoreDraft] = useState<(() => void) | null>(null)
  const [body, setBody] = useState("")
  const [attachments, setAttachments] = useState<UploadedAttachment[]>([])
  const [composerError, setError] = useState<string | null>(null)
  const editorRef = useRef<RichComposerHandle>(null)
  const [fileIds, setFileIds] = useState(new Set<string>())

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
      setError(message)
    }
  }
  return {
    editorRef,
    body,
    setBody,
    fileIds,
    setFileIds,
    attachments,
    setAttachments,
    composerError,
    setComposerError,
    captureDraft,
    restoreDraft,
  }
}
