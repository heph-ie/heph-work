import type { AcpPermissionOption } from "@heph/protocol"
import { useApp } from "../app-context.js"
import { Button } from "../primitives/Button.js"

const actions = {
  allow_once: "approve",
  reject_once: "deny",
  allow_always: "approve-always",
  reject_always: "deny-always",
}

export function AcpPermissionActions({
  options,
  surface,
  disabled,
  submit,
}: {
  options: AcpPermissionOption[]
  surface: "approval" | "needs-you"
  disabled: boolean
  submit: (
    choice: { outcome: AcpPermissionOption["kind"]; optionId: string } | null,
  ) => void
}) {
  const { t } = useApp()
  const size = surface === "approval" ? "sm" : "md"
  const byKind = Map.groupBy(options, (option) => option.kind)
  return (
    <>
      <Button
        className="mr-auto"
        data-testid={`${surface}-cancel`}
        disabled={disabled}
        onClick={() => submit(null)}
        size={size}
        variant="ghost"
      >
        {t.cancelGate}
      </Button>
      {!options.length && (
        <span className="text-xs text-ink-muted">
          {t.acpPermission.invalid}
        </span>
      )}
      {options.map(({ kind, name, optionId }) => (
        <Button
          key={optionId}
          data-testid={`${surface}-${actions[kind]}`}
          disabled={disabled}
          onClick={() => submit({ outcome: kind, optionId })}
          size={size}
          variant={kind === "allow_once" ? "primary" : "secondary"}
        >
          {t.acpPermission[kind]}
          {(byKind.get(kind)?.length ?? 0) > 1 && (
            <bdi className="max-w-36 truncate" title={name}>
              {optionId}
            </bdi>
          )}
        </Button>
      ))}
    </>
  )
}
