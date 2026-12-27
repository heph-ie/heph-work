import { AtSign, Copy, Eye, File, FileBox, Search } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import { useApp } from "../app-context.js"
import { isImeCompositionKey } from "../lib/ime.js"
import { renderMarkdown } from "../lib/markdown.js"
import { dispatchInsertComposerQuote } from "../lib/ui-events.js"
import type { WorkspaceFileContent } from "../rpc-client.js"
import { OpenInMenu } from "./OpenInMenu.js"

interface Props {
  workspaceId: string
  threadId?: string
  initialFilePath?: string
  initialLine?: number
  onClose?: () => void
}

function sizeLabel(bytes: number) {
  return bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`
}

function Source({ content, line }: { content: string; line?: number }) {
  const target = useRef<HTMLSpanElement>(null)
  useEffect(() => {
    if (line) target.current?.scrollIntoView?.({ block: "center" })
  }, [line])
  return (
    <pre className="min-h-0 flex-1 overflow-auto py-2 font-mono text-xs leading-5">
      {content.split("\n").map((value, index) => {
        const number = index + 1
        const marked = number === line
        return (
          <span
            key={number}
            ref={marked ? target : null}
            className={`block min-w-max pr-3 ${marked ? "bg-accent-soft text-accent-text" : ""}`}
          >
            <span
              aria-hidden
              className="inline-block min-w-10 select-none px-2 text-right text-ink-muted"
            >
              {number}
            </span>
            {value}
          </span>
        )
      })}
    </pre>
  )
}
export function FilesDrawer(props: Props) {
  return (
    <BrowserPane
      key={JSON.stringify([
        props.workspaceId,
        props.threadId,
        props.initialFilePath,
        props.initialLine,
      ])}
      {...props}
    />
  )
}

function BrowserPane({
  workspaceId,
  threadId,
  initialFilePath,
  initialLine,
}: Props) {
  const { client, t } = useApp()
  const labels = t.filesDrawer
  const [selected, setSelected] = useState(initialFilePath)
  const [query, setQuery] = useState("")
  const [composing, setComposing] = useState(false)
  const [files, setFiles] = useState<string[]>()
  const [error, setError] = useState("")
  useEffect(() => {
    setFiles(undefined)
    setError("")
    if (composing) return
    let active = true
    const timer = setTimeout(
      () => {
        client
          .call<Array<{ path: string; name: string }>>("workspace.listFiles", {
            workspaceId,
            threadId,
            query,
            limit: 100,
          })
          .then(
            (result) => {
              if (active) {
                setFiles(result.map((file) => file.path))
                setError("")
              }
            },
            (reason) => {
              if (active) setError(String(reason))
            },
          )
      },
      query ? 200 : 0,
    )
    return () => {
      active = false
      clearTimeout(timer)
    }
  }, [client, workspaceId, threadId, query, composing])
  return (
    <div
      data-testid="inspector-files-panel"
      className="flex min-h-0 flex-1 flex-col text-xs text-ink-secondary"
    >
      <label className="m-2 flex items-center gap-2 rounded-md bg-subtle px-2 focus-within:ring-1 focus-within:ring-accent">
        <Search aria-hidden size={14} />
        <input
          type="search"
          aria-label={labels.filterPlaceholder}
          placeholder={labels.filterPlaceholder}
          className="h-8 min-w-0 flex-1 bg-transparent text-ink-primary outline-none"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onCompositionStart={() => setComposing(true)}
          onCompositionEnd={() => setComposing(false)}
          onKeyDown={(event) => {
            if (composing || isImeCompositionKey(event)) {
              event.stopPropagation()
              return
            }
            if (event.key === "Enter" && files?.[0]) setSelected(files[0])
          }}
        />
      </label>
      <div
        className={`overflow-auto px-2 pb-2 ${selected ? "max-h-[32%]" : "flex-1"}`}
      >
        {error ||
          (!files
            ? labels.loading
            : files.length === 0
              ? labels.empty
              : files.map((path) => (
                  <button
                    type="button"
                    key={path}
                    title={path}
                    aria-label={path}
                    aria-pressed={selected === path}
                    className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-hover aria-pressed:bg-accent-soft aria-pressed:text-accent-text"
                    onClick={() => setSelected(path)}
                  >
                    <File aria-hidden size={14} className="shrink-0" />
                    <span className="truncate" dir="rtl">
                      <bdi>{path}</bdi>
                    </span>
                  </button>
                )))}
      </div>
      {selected && (
        <Preview
          key={selected}
          workspaceId={workspaceId}
          path={selected}
          line={selected === initialFilePath ? initialLine : undefined}
        />
      )}
    </div>
  )
}

const actionStyle =
  "inline-flex size-7 shrink-0 items-center justify-center rounded-md hover:bg-hover aria-pressed:bg-accent-soft"

function Preview({
  workspaceId,
  path,
  line,
}: {
  workspaceId: string
  path: string
  line?: number
}) {
  const { client, t, toast } = useApp()
  const labels = t.filesDrawer
  const [file, setFile] = useState<WorkspaceFileContent>()
  const [error, setError] = useState("")
  const [markdown, setMarkdown] = useState(false)
  useEffect(() => {
    let active = true
    client.workspaceReadFile({ workspaceId, path }).then(
      (result) => {
        if (active) setFile(result)
      },
      (reason) => {
        if (active) setError(String(reason))
      },
    )
    return () => {
      active = false
    }
  }, [client, workspaceId, path])
  async function copyPath() {
    try {
      await navigator.clipboard.writeText(path)
      toast.show({ title: t.copiedToClipboard, tone: "done" })
    } catch {
      toast.show({ title: t.requestFailed, tone: "fail" })
    }
  }
  return (
    <section className="flex min-h-0 flex-1 flex-col border-t border-hairline">
      <header className="flex shrink-0 flex-wrap items-center gap-1 border-b border-hairline bg-tray/35 px-2 py-1">
        <span
          className="min-w-16 flex-1 truncate font-mono text-ink-primary"
          title={path}
        >
          {path}
        </span>
        {file && (
          <span
            className="rounded bg-subtle px-1 text-xs tabular-nums"
            title={labels.sizeBytes(file.size)}
          >
            {sizeLabel(file.size)}
          </span>
        )}
        {file?.kind === "text" && /\.mdx?$/i.test(path) && (
          <button
            type="button"
            className={actionStyle}
            aria-label="Markdown"
            title="Markdown"
            aria-pressed={markdown}
            onClick={() => setMarkdown(!markdown)}
          >
            <Eye size={14} />
          </button>
        )}
        <button
          type="button"
          className={actionStyle}
          aria-label={labels.insertPath}
          title={labels.insertPath}
          onClick={() => dispatchInsertComposerQuote(`@${path} `)}
        >
          <AtSign size={14} />
        </button>
        <button
          type="button"
          className={actionStyle}
          aria-label={labels.copyPath}
          title={labels.copyPath}
          onClick={copyPath}
        >
          <Copy size={14} />
        </button>
        <OpenInMenu workspaceId={workspaceId} path={path} compact />
      </header>
      {!file ? (
        <p className="break-words p-3">{error || labels.loading}</p>
      ) : file.kind === "image" ? (
        <div className="grid min-h-0 flex-1 place-items-center overflow-auto p-3">
          <img
            className="max-h-full max-w-full object-contain"
            alt={path}
            src={client.resourceUrl(file.previewUrl)}
          />
        </div>
      ) : file.kind === "binary" ? (
        <div className="m-3 flex flex-col items-center gap-2 overflow-auto rounded-lg bg-subtle p-4 text-center">
          <FileBox size={24} />
          {labels.binaryNotice}
          <span className="text-ink-muted">
            {file.mimeType} · {labels.sizeBytes(file.size)}
          </span>
        </div>
      ) : (
        <>
          {file.truncated && (
            <p className="bg-subtle px-3 py-1.5 text-ink-muted">
              {labels.truncatedNotice}
            </p>
          )}
          {markdown ? (
            <div className="overflow-auto p-3">
              {renderMarkdown(file.content, [])}
            </div>
          ) : (
            <Source content={file.content} line={line} />
          )}
        </>
      )}
    </section>
  )
}
