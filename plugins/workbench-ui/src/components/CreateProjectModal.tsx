import type { Workspace } from "@heph/protocol"
import { Button, Dialog, Field, Input } from "@heph/ui"
import { useEffect, useId, useRef, useState } from "react"
import { useApp } from "../app-context.js"
import { isImeCompositionKey } from "../lib/ime.js"
import { upsertEntity } from "../lib/project-helpers.js"
import { DirectoryPicker } from "./DirectoryPicker.js"

function basename(path: string) {
  return (
    path
      .trim()
      .split(/[\\/]+/)
      .filter(Boolean)
      .at(-1) ?? ""
  )
}
export function CreateProjectModal({ onClose }: { onClose: () => void }) {
  const formId = useId()
  const { client, stores, t, navigate } = useApp()
  const [name, setName] = useState("")
  const [rootPath, setRootPath] = useState("")
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const submittingRef = useRef(false)
  function requestClose() {
    if (!submittingRef.current) onClose()
  }
  useEffect(() => {
    function onWindowKeyDown(event: KeyboardEvent) {
      if (
        event.eventPhase !== event.AT_TARGET ||
        event.defaultPrevented ||
        isImeCompositionKey(event)
      ) {
        return
      }
      if (event.key === "Escape") {
        if (submittingRef.current) return
        onClose()
      }
    }
    window.addEventListener("keydown", onWindowKeyDown)
    return () => window.removeEventListener("keydown", onWindowKeyDown)
  }, [onClose])

  async function handleSubmit() {
    if (submittingRef.current) {
      return
    }
    const trimmedName = name.trim()
    const trimmedPath = rootPath.trim()
    if (!trimmedName || !trimmedPath) {
      setError(t.workspaceRequired)
      return
    }
    submittingRef.current = true

    setSubmitting(true)
    setError(null)
    try {
      const workspace = await client.call<Workspace>("workspace.create", {
        name: trimmedName,
        rootPath: trimmedPath,
      })
      stores.workspace.set((prev) => upsertEntity(prev, workspace))
      navigate({ kind: "start", workspaceId: workspace.id })
      onClose()
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause)

      setError(message)
    } finally {
      submittingRef.current = false
      setSubmitting(false)
    }
  }

  function changePath(next: string) {
    if (!name.trim() || name === basename(rootPath)) setName(basename(next))
    setRootPath(next)
    setError(null)
  }
  return (
    <Dialog
      open
      closeLabel={t.close}
      size="md"
      onClose={requestClose}
      title={t.newProject}
      footer={
        <>
          <Button
            disabled={submitting}
            onClick={requestClose}
            size="sm"
            variant="ghost"
          >
            {t.cancel}
          </Button>
          <Button
            data-testid="create-project-submit"
            loading={submitting}
            size="sm"
            form={formId}
            type="submit"
            variant="primary"
          >
            {submitting ? t.creating : t.create}
          </Button>
        </>
      }
    >
      <form
        id={formId}
        className="space-y-3"
        data-testid="create-project-modal"
        onKeyDownCapture={(event) => {
          if (isImeCompositionKey(event) && event.key === "Enter") {
            event.preventDefault()
          }
        }}
        onSubmit={(event) => {
          event.preventDefault()
          void handleSubmit()
        }}
      >
        <Field label={t.workspacePath}>
          <div className="grid grid-cols-[1fr_auto] items-center gap-1.5 [&>div]:contents [&>div>div+div]:col-span-full">
            <Input
              className="font-mono"
              disabled={submitting}
              data-testid="create-project-path"
              placeholder="/path/to/repo"
              value={rootPath}
              onChange={(event) => changePath(event.target.value)}
            />
            {/* Use only the browser portion of DirectoryPicker. */}
            <DirectoryPicker
              disabled={submitting}
              inputClassName="hidden"
              inputTestId="dir-picker-path"
              value={rootPath}
              onChange={changePath}
            />
          </div>
        </Field>
        <Field label={t.projectName}>
          <Input
            data-testid="create-project-name"
            disabled={submitting}
            onChange={(event) => setName(event.target.value)}
            placeholder="heph-work"
            value={name}
          />
        </Field>
        {error ? (
          <div className="mt-3 rounded-[var(--r-sm)] bg-status-fail px-2.5 py-1.5 text-[12px] text-status-fail-fg">
            {error}
          </div>
        ) : null}
      </form>
    </Dialog>
  )
}
