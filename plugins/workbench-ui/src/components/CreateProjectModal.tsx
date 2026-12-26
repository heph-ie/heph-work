import type { Workspace } from "@heph/protocol"
import { useEffect, useRef, useState } from "react"
import { useApp } from "../app-context.js"
import { isImeCompositionKey } from "../lib/ime.js"
import { upsertEntity } from "../lib/project-helpers.js"
import { Button } from "../primitives/Button.js"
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
      if (isImeCompositionKey(event)) {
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

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: modal backdrop
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/20"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          requestClose()
        }
      }}
      role="presentation"
    >
      <form
        className="w-[460px] max-w-[92vw] rounded-[var(--r-sheet)] bg-surface p-5 shadow-sheet"
        data-testid="create-project-modal"
        onKeyDown={(event) => {
          if (isImeCompositionKey(event) && event.key === "Enter") {
            event.preventDefault()
          }
        }}
        onSubmit={(event) => {
          event.preventDefault()
          void handleSubmit()
        }}
      >
        <div className="pb-3 text-[14px] font-semibold tracking-[-0.015em] text-ink-primary">
          {t.newProject}
        </div>

        <div className="space-y-3">
          <div className="block text-[12px] text-ink-secondary">
            <div>{t.workspacePath}</div>
            <DirectoryPicker
              disabled={submitting}
              inputTestId="create-project-path"
              onChange={(next) => {
                if (!name.trim() || name === basename(rootPath))
                  setName(basename(next))
                setRootPath(next)
                setError(null)
              }}
              placeholder="/path/to/repo"
              value={rootPath}
            />
          </div>

          <label className="block text-[12px] text-ink-secondary">
            {t.projectName}
            <input
              className="mt-1 h-8 w-full rounded-[var(--r-sm)] bg-canvas px-2.5 text-[13px] text-ink-primary outline-none shadow-hairline disabled:opacity-60"
              data-testid="create-project-name"
              disabled={submitting}
              onChange={(event) => setName(event.target.value)}
              onKeyDown={(event) => {
                if (isImeCompositionKey(event) && event.key === "Enter") {
                  event.preventDefault()
                }
              }}
              placeholder="heph-work"
              value={name}
            />
          </label>
        </div>
        {error ? (
          <div className="mt-3 rounded-[var(--r-sm)] bg-status-fail px-2.5 py-1.5 text-[12px] text-status-fail-fg">
            {error}
          </div>
        ) : null}

        <div className="mt-4 flex justify-end gap-2">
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
            type="submit"
            variant="primary"
          >
            {submitting ? t.creating : t.create}
          </Button>
        </div>
      </form>
    </div>
  )
}
