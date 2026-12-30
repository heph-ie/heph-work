import { Button, Dialog } from "@heph/ui"
import type { DiffLabels } from "./diff-labels.js"
import type { DiscardReview } from "./git-actions.js"

export function DiscardDialog({
  t,
  review,
  disabled,
  onClose,
  onConfirm,
}: {
  t: DiffLabels
  review: DiscardReview | null
  disabled: boolean
  onClose: () => void
  onConfirm: (file: DiscardReview) => void
}) {
  return (
    <Dialog
      open={review !== null}
      onClose={onClose}
      title={t.discardConfirmTitle}
      description={t.discardConfirmBody}
      closeLabel={t.close}
      size="sm"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            {t.cancel}
          </Button>
          <Button
            variant="destructive"
            disabled={disabled}
            onClick={() => review && onConfirm(review)}
          >
            {t.discard}
          </Button>
        </>
      }
    >
      <div className="hgd-discard">{review?.path}</div>
    </Dialog>
  )
}
