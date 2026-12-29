import { acpPermissionOptions, type DecisionGate } from "@heph/protocol"
import { useEffect, useRef, useState } from "react"
import { useApp } from "../app-context.js"
import { permissionDetails } from "../lib/permission-details.js"
import { asRecord, firstNonBlank } from "../lib/record.js"
import { maskSensitiveConfig } from "../lib/secret-mask.js"
import { submitGate } from "../lib/submit-gate.js"
import { Button } from "../primitives/Button.js"
import { AcpPermissionActions } from "./AcpPermissionActions.js"
import { QuestionReply } from "./QuestionReply.js"

// ask_human_gate accepts { id, label } and the workbench also supports
// { value, label }. Preserve the original indices, including malformed rows.
function questionOptions(options: unknown) {
  if (!Array.isArray(options)) return []
  return options.map((option) => {
    const fields = asRecord(option)
    const id = firstNonBlank(fields.id)
    return id
      ? {
          ...fields,
          label: firstNonBlank(fields.label) ?? id,
          value: firstNonBlank(fields.value) ?? id,
        }
      : option
  })
}

export function ApprovalCard({
  gate,
  worktreePath,
  branch,
  remaining,
  onNext,
  draft,
  setDraft,
}: {
  gate: DecisionGate
  worktreePath: string
  branch?: string
  remaining: number
  onNext: () => void
  draft: string
  setDraft: (draft: string) => void
}) {
  const { client, stores, t } = useApp()
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string>()
  const mounted = useRef(false)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  if (gate.status !== "pending") return null

  const payload = asRecord(gate.payload)
  const question = gate.kind === "question"
  const acp =
    gate.kind === "permission" ? acpPermissionOptions(payload) : undefined
  const details = permissionDetails(gate)
  const plugin = details?.pluginTool
  const session = details?.allowSessionOption
  const context =
    question && payload.context != null
      ? maskSensitiveConfig(
          firstNonBlank(payload.context) ??
            JSON.stringify(payload.context, null, 2),
        ).masked
      : undefined
  const description = question
    ? firstNonBlank(payload.question)
    : details?.description
  const scope = question
    ? t.approvalQuestion
    : session
      ? t.approvalSession
      : acp &&
          (!acp.length || acp.some((option) => option.kind.endsWith("_always")))
        ? undefined
        : t.approvalOnce

  async function submit(resolution: Record<string, unknown> | null) {
    if (submitting) return
    setSubmitting(true)
    setError(undefined)
    try {
      await submitGate({ client, stores, t }, gate, resolution)
    } catch (cause) {
      if (!mounted.current) return
      setError(
        cause instanceof Error && cause.message
          ? cause.message
          : t.requestFailed,
      )
    } finally {
      if (mounted.current) setSubmitting(false)
    }
  }

  return (
    <div
      className="overflow-hidden rounded-[10px] bg-surface shadow-hairline"
      data-testid={`approval-card-${gate.id}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-b-[0.5px] border-hairline px-3 py-2">
        <div className="min-w-0 flex-1 basis-36 text-[13px] font-semibold text-ink-primary [overflow-wrap:anywhere]">
          {gate.title}
        </div>
        <div className="ml-auto flex shrink-0 items-center gap-1 text-[11.5px] tabular-nums text-ink-muted">
          <span aria-live="polite">{t.approvalRemaining(remaining)}</span>
          {remaining > 1 && (
            <>
              <span aria-hidden>·</span>
              <Button
                data-testid="approval-next"
                disabled={submitting}
                onClick={onNext}
                size="sm"
                variant="ghost"
              >
                {t.nextGate}
              </Button>
            </>
          )}
        </div>
      </div>
      <div className="flex flex-col gap-1.5 px-3 py-2 text-[12px] text-ink-secondary [overflow-wrap:anywhere]">
        {description && description !== gate.title && (
          <p className="whitespace-pre-wrap">{description}</p>
        )}
        {context && (
          <pre className="max-h-28 overflow-auto whitespace-pre-wrap font-mono text-[11.5px]">
            {context}
          </pre>
        )}
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 [&>dt]:text-ink-muted [&>dd]:text-ink-primary">
          {details?.command && (
            <>
              <dt>{t.commandLabel}</dt>
              <dd className="whitespace-pre-wrap font-mono">
                {details.command}
              </dd>
            </>
          )}
          {details?.cwd && (
            <>
              <dt>{t.workingDirectoryLabel}</dt>
              <dd className="whitespace-pre-wrap font-mono">{details.cwd}</dd>
            </>
          )}
          {details?.resources.length ? (
            <>
              <dt>{t.approvalResource}</dt>
              <dd className="whitespace-pre-wrap font-mono">
                {details.resources.map((path) => (
                  <div key={path}>{path}</div>
                ))}
              </dd>
            </>
          ) : null}
          <dt>{t.worktreeLabel}</dt>
          <dd className="flex flex-wrap gap-x-2 font-mono">
            {branch && <span className="text-ink-secondary">{branch}</span>}
            <span className="whitespace-pre-wrap">{worktreePath}</span>
          </dd>
          {scope && (
            <>
              <dt>{t.scopeLabel}</dt>
              <dd>{scope}</dd>
            </>
          )}
        </dl>
        {error && (
          <div role="alert" className="text-status-fail-fg">
            {error}
          </div>
        )}
      </div>
      <div className="flex flex-col gap-1.5 border-t-[0.5px] border-hairline bg-tray px-3 py-2">
        {question ? (
          <QuestionReply
            id={gate.id}
            options={questionOptions(payload.options)}
            submitting={submitting}
            draft={draft}
            setDraft={setDraft}
            onDismiss={() => void submit(null)}
            onAnswer={(value, optionIndex) =>
              void submit({
                outcome: "answered",
                value,
                ...(optionIndex === undefined
                  ? { note: value }
                  : { optionIndex }),
              })
            }
          />
        ) : acp ? (
          <div className="flex flex-wrap items-center justify-end gap-1.5">
            <AcpPermissionActions
              options={acp}
              surface="approval"
              disabled={submitting}
              submit={submit}
            />
          </div>
        ) : (
          <div className="flex flex-wrap items-center justify-end gap-1.5">
            {!plugin && (
              <Button
                className="mr-auto"
                data-testid="approval-cancel"
                disabled={submitting}
                onClick={() => void submit(null)}
                size="sm"
                variant="ghost"
              >
                {t.cancelGate}
              </Button>
            )}
            <Button
              data-testid="approval-deny"
              disabled={submitting}
              onClick={() => void submit({ outcome: "rejected" })}
              size="sm"
              variant="ghost"
            >
              {plugin ? t.reject : t.deny}
            </Button>
            <Button
              data-testid="approval-approve"
              disabled={submitting}
              onClick={() => void submit({ outcome: "approved" })}
              size="sm"
              variant="primary"
            >
              {t.approve}
            </Button>
            {session && (
              <Button
                data-testid="approval-approve-session"
                disabled={submitting}
                onClick={() => void submit({ outcome: "approve_session" })}
                size="sm"
                variant="secondary"
              >
                {t.approveSession}
              </Button>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
