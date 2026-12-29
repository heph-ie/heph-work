import type { DecisionGate } from "@heph/protocol"
import { useState } from "react"
import { useApp } from "../app-context.js"
import { Button } from "../primitives/Button.js"

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function describePayload(
  payload: unknown,
  gateTitle: string,
): { key: string; value: string }[] {
  const fields = record(payload)
  const request = record(fields.request)
  const tool = record(record(request.raw).toolCall)
  const input = record(tool.rawInput)
  return Object.entries({
    intent: request.intent,
    title:
      typeof request.title === "string" && gateTitle.endsWith(request.title)
        ? undefined
        : request.title,
    ...input,
    ...fields,
  })
    .filter(
      ([, value]) => typeof value === "string" || typeof value === "number",
    )
    .slice(0, 6)
    .map(([key, value]) => ({ key, value: String(value) }))
}

/**
 * Inline permission/question decision card (`.approval-card`):
 * 12px card with composer shadow, 2-column key-value grid, and recessed
 * tray footer with Deny / Approve actions.
 */
export function ApprovalCard({ gate }: { gate: DecisionGate }) {
  const { client, t } = useApp()
  const [submitting, setSubmitting] = useState(false)
  if (gate.status !== "pending") return null
  const payload = record(gate.payload)
  const plugin = gate.kind === "permission" && payload.source === "plugin_tool"
  const fields = plugin ? [] : describePayload(gate.payload, gate.title)
  async function submit(
    outcome: "cancelled" | "approved" | "rejected" | "approve_session",
  ) {
    if (submitting) return
    setSubmitting(true)
    const gateId = gate.id
    try {
      if (outcome === "cancelled") await client.call("gate.cancel", { gateId })
      else
        await client.call("gate.resolve", { gateId, resolution: { outcome } })
    } catch {
      setSubmitting(false)
    }
  }

  return (
    <div
      className="overflow-hidden rounded-[10px] bg-surface shadow-hairline"
      data-testid={`approval-card-${gate.id}`}
    >
      <div className="flex items-center justify-between gap-3 border-b border-hairline px-[15px] py-[11px]">
        <div className="min-w-0">
          <div className="truncate text-[13px] font-semibold text-ink-primary">
            {gate.title}
          </div>
        </div>
      </div>
      {plugin && typeof payload.detail === "string" && payload.detail ? (
        <p className="whitespace-pre-wrap break-words px-[15px] py-2.5 text-[12px] text-ink-secondary">
          {payload.detail}
        </p>
      ) : null}
      {fields.length > 0 ? (
        <div className="grid grid-cols-[82px_1fr] gap-y-1.5 px-[15px] py-2.5 text-[12px]">
          {fields.map((field) => (
            <div className="contents" key={field.key}>
              <span className="text-ink-muted">{field.key}</span>
              <span className="break-all font-mono text-ink-primary">
                {field.value}
              </span>
            </div>
          ))}
        </div>
      ) : null}
      <div className="flex items-center justify-between border-t border-hairline bg-tray px-[15px] py-[9px]">
        {!plugin && (
          <Button
            data-testid="approval-cancel"
            disabled={submitting}
            onClick={() => void submit("cancelled")}
            size="sm"
            variant="ghost"
          >
            {t.cancelGate}
          </Button>
        )}
        <div className="ml-auto flex flex-wrap items-center justify-end gap-1.5">
          <Button
            data-testid="approval-deny"
            disabled={submitting}
            onClick={() => void submit("rejected")}
            size="sm"
            variant="ghost"
          >
            {plugin ? t.reject : t.deny}
          </Button>
          <Button
            data-testid="approval-approve"
            disabled={submitting}
            onClick={() => void submit("approved")}
            size="sm"
            variant="primary"
          >
            {t.approve}
          </Button>
          {plugin && payload.allowSessionOption === true && (
            <Button
              data-testid="approval-approve-session"
              disabled={submitting}
              onClick={() => void submit("approve_session")}
              size="sm"
              variant="secondary"
            >
              {t.approveSession}
            </Button>
          )}
        </div>
      </div>
    </div>
  )
}
