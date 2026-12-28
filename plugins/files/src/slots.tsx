import type {
  FileActionTarget,
  FilePreviewTarget,
  HephClientContext,
  UiMount,
} from "@heph/plugin-sdk/client"
import { mountReactSlot } from "@heph/plugin-sdk/react-slot"
import { Files } from "lucide-react"
import {
  type ReactNode,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react"
import { resolvePreviewer } from "./preview-registry.js"

function useSlots<K extends "fileAction" | "filePreviewer">(
  { ui }: HephClientContext,
  kind: K,
) {
  const [, refresh] = useReducer((n) => n + 1, 0)
  useLayoutEffect(() => ui.subscribe(refresh), [ui])
  return ui.list(kind)
}

function Slot<T>({
  spec,
  target,
  className,
  fallback,
}: {
  spec: { mount: (container: HTMLElement, target: T) => ReturnType<UiMount> }
  target: T
  className?: string
  fallback?: ReactNode
}) {
  const [failed, setFailed] = useState<{ spec: typeof spec; target: T }>()
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (!ref.current) return
    // Each mount owns its node until deferred React root cleanup completes.
    const container = ref.current.appendChild(document.createElement("div"))
    if (className) container.style.height = "100%"
    let dispose: ReturnType<UiMount>
    try {
      dispose = spec.mount(container, target)
    } catch {
      container.remove()
      setFailed({ spec, target })
      return
    }
    return () => {
      try {
        dispose?.()
      } finally {
        container.remove()
      }
    }
  }, [spec, target, className])
  if (failed?.spec === spec && failed.target === target) return fallback
  return <div ref={ref} className={className} />
}

export function FileActions({
  ctx,
  target,
}: {
  ctx: HephClientContext
  target: FileActionTarget
}) {
  const { workspaceId, threadId, path, compact, testId } = target
  const stable = useMemo(
    () => ({ workspaceId, threadId, path, compact, testId }),
    [workspaceId, threadId, path, compact, testId],
  )
  return useSlots(ctx, "fileAction").map((spec) => (
    <Slot key={spec.id} spec={spec} target={stable} />
  ))
}

export function FilePreview({
  ctx,
  target,
  children,
}: {
  ctx: HephClientContext
  target: FilePreviewTarget
  children: ReactNode
}) {
  const { workspaceId, threadId, path, line, file } = target
  const stable = useMemo(
    () => ({ workspaceId, threadId, path, line, file }),
    [workspaceId, threadId, path, line, file],
  )
  const spec = resolvePreviewer(useSlots(ctx, "filePreviewer"), stable)
  return spec ? (
    <Slot
      key={spec.id}
      spec={spec}
      target={stable}
      className="heph-file-preview"
      fallback={children}
    />
  ) : (
    children
  )
}

export function mountFilesIcon(ctx: HephClientContext, container: HTMLElement) {
  return mountReactSlot(
    ctx.runtime,
    container,
    <Files size={15} strokeWidth={1.75} />,
  )
}
