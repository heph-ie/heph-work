import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
} from "react"
import { Button } from "./Button.js"
import { isImeCompositionKey } from "./ime.js"
import { Dialog } from "./overlays.js"

export interface ConfirmOptions {
  title: ReactNode
  description?: ReactNode
  confirmLabel?: string
  cancelLabel?: string
  tone?: "default" | "danger"
  closeLabel?: string
}

export function ConfirmDialog({
  open,
  pending = false,
  onConfirm,
  onCancel,
  confirmLabel = "Confirm",
  cancelLabel = "Cancel",
  tone = "default",
  ...labels
}: ConfirmOptions & {
  pending?: boolean
  open: boolean
  onConfirm: () => void
  onCancel: () => void
}) {
  return (
    <Dialog
      {...labels}
      open={open}
      size="sm"
      dismissible={!pending}
      onClose={onCancel}
      onEnter={pending ? undefined : onConfirm}
      footer={
        <>
          <Button variant="secondary" disabled={pending} onClick={onCancel}>
            {cancelLabel}
          </Button>
          <Button
            disabled={pending}
            variant={tone === "danger" ? "destructive" : "primary"}
            onKeyDown={(event) => {
              if (event.key === "Enter" && isImeCompositionKey(event))
                event.preventDefault()
            }}
            onClick={onConfirm}
          >
            {confirmLabel}
          </Button>
        </>
      }
    >
      {null}
    </Dialog>
  )
}

type Confirm = (options: ConfirmOptions) => Promise<boolean>
interface Request {
  options: ConfirmOptions
  resolve: (value: boolean) => void
}
const ConfirmContext = createContext<Confirm | null>(null)

export function useConfirm(): Confirm {
  const confirm = useContext(ConfirmContext)
  if (!confirm) throw new Error("useConfirm requires a ConfirmProvider")
  return confirm
}

export function ConfirmProvider({ children }: { children: ReactNode }) {
  const queue = useRef<Request[]>([])
  const [current, setCurrent] = useState<Request>()
  const mounted = useRef(true)
  useLayoutEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      for (const request of queue.current.splice(0)) request.resolve(false)
    }
  }, [])
  const confirm = useCallback<Confirm>(
    (options) =>
      new Promise((resolve) => {
        if (!mounted.current) return resolve(false)
        const request = { options, resolve }
        if (queue.current.push(request) === 1) setCurrent(request)
      }),
    [],
  )
  function finish(value: boolean) {
    if (!current || current !== queue.current[0]) return
    queue.current.shift()
    setCurrent(queue.current[0])
    current.resolve(value)
  }
  return (
    <ConfirmContext.Provider value={confirm}>
      {children}
      {current && (
        <ConfirmDialog
          {...current.options}
          open
          onConfirm={() => finish(true)}
          onCancel={() => finish(false)}
        />
      )}
    </ConfirmContext.Provider>
  )
}
