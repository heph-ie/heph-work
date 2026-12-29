import { normalizeGateOption } from "@heph/protocol"
import { useApp } from "../app-context.js"
import { isImeCompositionKey } from "../lib/ime.js"
import { Button } from "../primitives/Button.js"

/** The caller owns the RPC. A peer reply must never resolve a human gate. */
export function QuestionReply({
  id,
  options,
  draft,
  setDraft,
  submitting,
  onAnswer,
  onDismiss,
}: {
  id: string
  options: unknown
  draft: string
  setDraft: (draft: string) => void
  submitting: boolean
  onAnswer: (answer: string, optionIndex?: number) => void
  onDismiss?: () => void
}) {
  const { t } = useApp()
  const prefix = onDismiss ? "approval-question" : "delegated-question"
  const placeholder = onDismiss
    ? t.customAnswerPlaceholder
    : t.answerQuestionPlaceholder
  const answer = draft.trim()
  return (
    <>
      {Array.isArray(options) && options.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {options.map((raw, index) => {
            const option = normalizeGateOption(raw)
            return (
              option && (
                <Button
                  className="max-w-full"
                  disabled={submitting}
                  key={option.value}
                  onClick={() => onAnswer(option.value, index)}
                  size="sm"
                  title={option.description ?? option.label}
                  variant="secondary"
                >
                  {option.label}
                </Button>
              )
            )
          })}
        </div>
      )}
      <div className="flex items-center gap-1.5">
        {onDismiss && (
          <Button
            data-testid="approval-cancel"
            disabled={submitting}
            onClick={onDismiss}
            size="sm"
            variant="ghost"
          >
            {t.cancelGate}
          </Button>
        )}
        <input
          aria-label={placeholder}
          className="h-8 min-w-0 flex-1 rounded-[7px] bg-subtle px-2.5 text-[13px] text-ink-primary shadow-[inset_0_0_0_0.5px_var(--border-hairline)] outline-none placeholder:text-ink-placeholder focus:shadow-[inset_0_0_0_1px_var(--accent-bg)]"
          data-testid={`${prefix}-input-${id}`}
          disabled={submitting}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (isImeCompositionKey(event) || event.key !== "Enter") return
            event.preventDefault()
            if (answer && !submitting) onAnswer(answer)
          }}
          placeholder={placeholder}
          type="text"
          value={draft}
        />
        <Button
          data-testid={`${prefix}-answer-${id}`}
          disabled={!answer || submitting}
          loading={submitting}
          onClick={() => onAnswer(answer)}
          size="sm"
          variant={onDismiss ? "primary" : "secondary"}
        >
          {t.answerQuestion}
        </Button>
      </div>
    </>
  )
}
