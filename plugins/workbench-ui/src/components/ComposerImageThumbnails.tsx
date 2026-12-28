import { useEffect, useRef, useState } from "react"
import { useApp } from "../app-context.js"

export interface ComposerImage {
  id: string
  artifactId?: string
  file: File
  uploading: boolean
}
export function useImagePreview(file?: File) {
  const [previewUrl, setPreviewUrl] = useState("")
  useEffect(() => {
    if (!file) return
    if (URL.createObjectURL) {
      const url = URL.createObjectURL(file)
      setPreviewUrl(url)
      return () => URL.revokeObjectURL(url)
    }
    const reader = new FileReader()
    reader.onload = () => setPreviewUrl(String(reader.result))
    reader.readAsDataURL(file)
    return () => reader.abort()
  }, [file])
  return file && previewUrl
}

function Thumbnail({
  image,
  onRemove,
}: {
  image: ComposerImage
  onRemove: (id: string) => void
}) {
  const { t } = useApp()
  const dialog = useRef<HTMLDialogElement>(null)
  function close() {
    const el = dialog.current
    if (el?.close) el.close()
    else el?.removeAttribute("open")
  }
  const { file, id, uploading } = image
  const previewUrl = useImagePreview(file)
  return (
    <div className="relative">
      <button
        type="button"
        aria-label={t.imagePreview}
        title={file.name}
        className="relative block size-14 cursor-pointer overflow-hidden rounded-[8px] bg-subtle after:pointer-events-none after:absolute after:inset-0 after:rounded-[8px] after:shadow-[inset_0_0_0_0.5px_var(--border-hairline)]"
        onClick={() => {
          const el = dialog.current
          if (el?.showModal) el.showModal()
          else el?.setAttribute("open", "")
        }}
      >
        {previewUrl && (
          <img
            alt={file.name}
            src={previewUrl}
            className="size-full object-cover transition-opacity hover:opacity-75"
          />
        )}
        {uploading && (
          <span className="absolute inset-0 grid place-items-center bg-surface/50">
            <span className="size-4 animate-spin rounded-full border-2 border-accent border-t-transparent" />
          </span>
        )}
      </button>
      <button
        type="button"
        className="absolute -right-1 -top-1 grid size-4 cursor-pointer place-items-center rounded-full bg-surface text-xs text-ink-secondary shadow-sheet hover:text-ink-primary"
        aria-label={t.removeAttachment}
        data-testid={`remove-image-${image.artifactId ?? id}`}
        onClick={() => onRemove(id)}
      >
        ×
      </button>
      <dialog
        ref={dialog}
        onKeyDown={(event) => {
          if (event.key === "Escape") close()
        }}
        aria-label={t.imagePreview}
        className="fixed m-auto rounded-[12px] bg-surface p-2 text-ink-primary shadow-sheet backdrop:bg-black/50"
        onClick={(event) => {
          if (event.target === event.currentTarget) close()
        }}
      >
        {previewUrl && (
          <img
            src={previewUrl}
            alt={file.name}
            className="max-h-[80vh] max-w-[85vw] rounded-[8px] object-contain"
          />
        )}
        <div className="flex items-center justify-between gap-3 px-1 pt-2 text-xs">
          <span className="truncate">{file.name}</span>
          <button
            type="button"
            className="cursor-pointer"
            aria-label={t.cancel}
            onClick={close}
          >
            ×
          </button>
        </div>
      </dialog>
    </div>
  )
}

export function ComposerImageThumbnails({
  images,
  onRemove,
}: {
  images: ComposerImage[]
  onRemove: (id: string) => void
}) {
  return images.length ? (
    <div className="flex flex-wrap gap-2">
      {images.map((image) => (
        <Thumbnail key={image.id} image={image} onRemove={onRemove} />
      ))}
    </div>
  ) : null
}
