import {
  decodeWorkspaceFileUri,
  type HephClientContext,
} from "@heph/plugin-sdk/client"
import { isImeCompositionKey } from "@heph/ui"
import {
  AtSign,
  ChevronDown,
  ChevronRight,
  Copy,
  Eye,
  File,
  FileBox,
  FileCode,
  Files,
  FileText,
  Folder,
  FolderOpen,
  Image,
  RefreshCw,
  Search,
  X,
} from "lucide-react"
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react"
import { renderMarkdown } from "./markdown.js"
import { FileActions, FilePreview } from "./slots.js"

type WorkspaceDirEntry = {
  name: string
  path: string
  kind: "dir" | "file"
}

type WorkspaceFileContent =
  | {
      path: string
      size: number
      kind: "text"
      language: string
      content: string
      truncated: boolean
    }
  | {
      path: string
      size: number
      kind: "image"
      mimeType: string
      previewUrl: string
    }
  | {
      path: string
      size: number
      kind: "binary"
      mimeType: string
      previewUrl: string
    }
const messages = {
  en: {
    closeTab: "Close tab",
    tabLabel: "Files",
    filterPlaceholder: "Filter files…",
    empty: "No files",
    retry: "Retry",
    loading: "Loading files…",
    truncatedNotice: "Preview truncated. Open the file to see all content.",
    binaryNotice: "Preview unavailable for binary files.",
    insertPath: "Insert path into chat",
    copyPath: "Copy path",
    sizeBytes: (n: number) => `${n} bytes`,
    refresh: "Refresh",
    requestFailed: "Request failed",
    copiedToClipboard: "Copied to clipboard",
  },
  "zh-CN": {
    closeTab: "关闭标签页",
    tabLabel: "文件",
    filterPlaceholder: "筛选文件…",
    empty: "暂无文件",
    retry: "重试",
    loading: "正在加载文件…",
    truncatedNotice: "预览已截断，打开文件可查看完整内容。",
    binaryNotice: "无法预览二进制文件。",
    insertPath: "将路径插入对话",
    copyPath: "复制路径",
    sizeBytes: (n: number) => `${n} 字节`,
    refresh: "刷新",
    requestFailed: "请求失败",
    copiedToClipboard: "已复制到剪贴板",
  },
}

interface Props {
  ctx: HephClientContext
  workspaceId: string
  threadId?: string
  locale: keyof typeof messages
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
type Selection = ReturnType<HephClientContext["inspector"]["getState"]>

export function FilesDrawer({
  ctx,
  params,
}: {
  ctx: HephClientContext
  params?: Record<string, unknown>
}) {
  const { workbench, inspector } = ctx
  const workspaceId = useSyncExternalStore(
    workbench.subscribe,
    () => workbench.getSnapshot().activeWorkspaceId,
  )
  const threadId =
    useSyncExternalStore(
      workbench.subscribe,
      () => workbench.getSnapshot().activeThreadId,
    ) ?? undefined
  const locale = useSyncExternalStore(
    workbench.subscribe,
    () => workbench.getSnapshot().locale,
  )
  const selection = useSyncExternalStore(
    inspector.subscribe,
    inspector.getState,
  )
  // Consume each selection once so a workspace switch cannot replay a stale path.
  const consumed = useRef<typeof selection | undefined>(undefined)
  useEffect(() => {
    if (!workspaceId) consumed.current = selection
  }, [workspaceId, selection])
  return workspaceId ? (
    <BrowserPane
      key={JSON.stringify([workspaceId, threadId])}
      ctx={ctx}
      workspaceId={workspaceId}
      threadId={threadId}
      locale={locale}
      selection={selection}
      consumed={consumed}
      params={params}
    />
  ) : null
}

function resourceTarget(uri: unknown, workspaceId: string, threadId?: string) {
  if (typeof uri !== "string") return
  // Inspector links can be relative to the active workspace.
  const url = uri.split("#", 1)[0]
  const [path, query] = url.split("?", 2)
  const scoped = new URLSearchParams(query).has("workspaceId")
  const target = decodeWorkspaceFileUri(
    scoped ? uri : `${path}?workspaceId=${encodeURIComponent(workspaceId)}`,
  )
  if (
    target?.workspaceId === workspaceId &&
    (!target.threadId || target.threadId === threadId)
  )
    return { ...target, path: target.path.replace(/^\/+/, "") }
}

type FileTab = { path: string; line?: number }

function FileIcon({ name }: { name: string }) {
  const Icon = /\.(png|jpe?g|gif|svg|webp|bmp|ico|avif)$/i.test(name)
    ? Image
    : /\.(mdx?|txt|log|csv|rst)$/i.test(name)
      ? FileText
      : /\.([cm]?[jt]sx?|py|rs|go|java|c|cpp|h|css|html|json|ya?ml|sh|rb|vue)$/i.test(
            name,
          )
        ? FileCode
        : File
  return <Icon aria-hidden size={14} className="shrink-0 text-ink-muted" />
}

function useDirectoryTree(
  client: HephClientContext["rpc"],
  workspaceId: string,
  threadId?: string,
) {
  const [expandedDirs, setExpandedDirs] = useState(new Set<string>())
  type Directory = {
    phase: "idle" | "loading" | "ready" | "failed"
    entries?: WorkspaceDirEntry[]
    error?: string
  }
  const [directories, setDirectories] = useState(new Map<string, Directory>())
  useEffect(() => {
    for (const path of ["", ...expandedDirs]) {
      const resource = directories.get(path)
      if (resource && resource.phase !== "idle") continue
      const loading: Directory = { phase: "loading" }
      setDirectories((current) => new Map(current).set(path, loading))
      function settle(result: Directory) {
        // A refresh replaces the map and invalidates outstanding responses.
        setDirectories((current) =>
          current.get(path) === loading
            ? new Map(current).set(path, result)
            : current,
        )
      }
      client
        .call<WorkspaceDirEntry[]>("workspace.listDir", {
          workspaceId,
          threadId,
          path,
        })
        .then(
          (entries) => settle({ phase: "ready", entries }),
          (reason) => settle({ phase: "failed", error: String(reason) }),
        )
    }
  }, [directories, expandedDirs, client, workspaceId, threadId])
  function retry(path: string) {
    setDirectories((current) => new Map(current).set(path, { phase: "idle" }))
  }
  function toggle(path: string) {
    const next = new Set(expandedDirs)
    if (!next.delete(path)) {
      next.add(path)
      if (directories.get(path)?.phase === "failed") retry(path)
    }
    setExpandedDirs(next)
  }
  return {
    expandedDirs,
    directories,
    toggle,
    retry,
    refresh: () => setDirectories(new Map()),
  }
}

function BrowserPane({
  workspaceId,
  threadId,
  selection,
  consumed,
  params,
  ctx,
  locale,
}: Props & {
  selection: Selection
  consumed: React.RefObject<Selection | undefined>
  params?: Record<string, unknown>
}) {
  const client = ctx.rpc
  const labels = messages[locale]
  const [openTabs, setOpenTabs] = useState<FileTab[]>([])
  const [selected, setSelected] = useState<string>()
  const activeTab = openTabs.find((tab) => tab.path === selected)
  const activeRef = useRef<HTMLDivElement>(null)

  const openFile = useCallback((path: string, line?: number) => {
    setOpenTabs((tabs) => {
      const next = { path, line }
      if (!tabs.some((tab) => tab.path === path)) return [...tabs, next]
      return tabs.map((tab) => (tab.path === path ? next : tab))
    })
    setSelected(path)
  }, [])

  useEffect(() => {
    if (consumed.current === selection) return
    const first = consumed.current === undefined
    consumed.current = selection
    if (
      selection &&
      selection.tabId !== "heph.files/files" &&
      selection.tabId !== "files"
    )
      return
    const target = selection?.params ?? (first ? params : undefined)
    const resource = resourceTarget(target?.uri, workspaceId, threadId)
    const path = target?.path ?? target?.filePath ?? resource?.path
    if (typeof path === "string" && path)
      openFile(
        path,
        typeof target?.line === "number" ? target.line : resource?.line,
      )
  }, [selection, consumed, params, openFile, workspaceId, threadId])

  useEffect(() => {
    if (selected)
      activeRef.current?.scrollIntoView?.({
        block: "nearest",
        inline: "nearest",
      })
  }, [selected])

  function closeTab(index: number) {
    if (openTabs[index]?.path === selected) {
      setSelected((openTabs[index + 1] ?? openTabs[index - 1])?.path)
    }
    setOpenTabs(openTabs.filter((_, i) => i !== index))
  }

  const tree = useDirectoryTree(client, workspaceId, threadId)

  function renderDirectory(path: string, depth: number): React.ReactNode {
    const { entries, error, phase } = tree.directories.get(path) ?? {}
    if (!entries?.length)
      return (
        <div
          style={{ paddingLeft: depth * 14 + 8 }}
          className="py-1 text-ink-muted"
        >
          {phase === "failed" ? (
            <>
              {error}{" "}
              <button
                type="button"
                className="underline"
                onClick={() => tree.retry(path)}
              >
                {labels.retry}
              </button>
            </>
          ) : entries ? (
            labels.empty
          ) : (
            labels.loading
          )}
        </div>
      )
    return entries.map((entry) => {
      const dir = entry.kind === "dir"
      const expanded = tree.expandedDirs.has(entry.path)
      const Chevron = expanded ? ChevronDown : ChevronRight
      const FolderIcon = expanded ? FolderOpen : Folder
      return (
        <div key={entry.path}>
          <button
            type="button"
            role="treeitem"
            aria-level={depth + 1}
            aria-expanded={dir ? expanded : undefined}
            aria-label={entry.path}
            title={entry.path}
            draggable
            onDragStart={({ dataTransfer }) => {
              dataTransfer.effectAllowed = "copy"
              dataTransfer.setData(
                "application/x-heph-workspace-file",
                JSON.stringify({
                  workspaceId,
                  threadId,
                  path: entry.path,
                  kind: entry.kind,
                }),
              )
              dataTransfer.setData("text/plain", `@${entry.path}`)
            }}
            className="flex w-full items-center gap-1.5 rounded-md py-1.5 pr-2 text-left hover:bg-hover"
            style={{ paddingLeft: depth * 14 + 8 }}
            onClick={() =>
              dir ? tree.toggle(entry.path) : openFile(entry.path)
            }
          >
            {dir ? (
              <>
                <Chevron
                  aria-hidden
                  size={13}
                  className="shrink-0 text-ink-muted"
                />
                <FolderIcon
                  aria-hidden
                  size={14}
                  className="shrink-0 text-accent-text"
                />
              </>
            ) : (
              <>
                <span className="w-[13px] shrink-0" />
                <FileIcon name={entry.name} />
              </>
            )}
            <span className="truncate">{entry.name}</span>
          </button>
          {dir && expanded && (
            <div className="relative">
              <span
                aria-hidden
                className="absolute inset-y-0 border-l border-hairline"
                style={{ left: depth * 14 + 14 }}
              />
              {renderDirectory(entry.path, depth + 1)}
            </div>
          )}
        </div>
      )
    })
  }

  const [query, setQuery] = useState("")
  const [composing, setComposing] = useState(false)
  const [files, setFiles] = useState<{ path: string; name: string }[]>()
  const [error, setError] = useState("")
  useEffect(() => {
    setFiles(undefined)
    setError("")
    if (composing || !query.trim()) return
    let active = true
    const timer = setTimeout(() => {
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
              setFiles(result)
              setError("")
            }
          },
          (reason) => {
            if (active) setError(String(reason))
          },
        )
    }, 150)
    return () => {
      active = false
      clearTimeout(timer)
    }
  }, [client, workspaceId, threadId, query, composing])
  return (
    <div
      data-testid="inspector-files-panel"
      className="flex min-h-0 flex-1 flex-col text-[13px] text-ink-secondary"
    >
      <header className="flex h-[46px] shrink-0 items-center gap-1 border-b border-hairline bg-tray/35 pl-2.5 pr-2">
        <button
          type="button"
          data-testid="files-tab-tree"
          aria-label={labels.tabLabel}
          title={labels.tabLabel}
          aria-pressed={!activeTab}
          onClick={() => setSelected(undefined)}
          className={`inline-flex h-[30px] shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-[8px] text-[12.5px] leading-none transition-all duration-[var(--t-fast)] ${
            !activeTab
              ? "bg-surface px-2.5 font-medium text-ink-primary shadow-pill"
              : "w-[30px] text-ink-muted hover:bg-hover hover:text-ink-primary"
          }`}
        >
          <Files
            aria-hidden
            size={14}
            strokeWidth={1.75}
            className="shrink-0"
          />
          {!activeTab ? <span>{labels.tabLabel}</span> : null}
        </button>
        <div className="flex h-full min-w-0 flex-1 items-center gap-1 overflow-x-auto px-0.5 py-1.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          {openTabs.map(({ path }, index) => {
            const name = path.split("/").at(-1) ?? path
            const active = selected === path
            return (
              <div
                key={path}
                ref={active ? activeRef : null}
                className={`group flex h-[30px] shrink-0 items-center rounded-[8px] transition-all duration-[var(--t-fast)] ${
                  active
                    ? "bg-surface text-ink-primary shadow-pill"
                    : "text-ink-muted hover:bg-hover hover:text-ink-primary"
                }`}
              >
                <button
                  type="button"
                  data-testid="files-tab-item"
                  title={path}
                  aria-pressed={active}
                  onClick={() => setSelected(path)}
                  className={`flex h-full max-w-[152px] cursor-pointer items-center gap-1.5 pl-2.5 pr-1 text-[12.5px] leading-none ${
                    active ? "font-medium text-ink-primary" : "text-inherit"
                  }`}
                >
                  <FileIcon name={name} />
                  <span className="truncate">{name}</span>
                </button>
                <button
                  type="button"
                  aria-label={`${labels.closeTab} ${path}`}
                  title={labels.closeTab}
                  className={`mr-1 grid size-5 shrink-0 cursor-pointer place-items-center rounded-[5px] text-ink-muted transition-colors hover:bg-hover hover:text-ink-primary ${
                    active
                      ? "opacity-75 hover:opacity-100"
                      : "opacity-55 group-hover:opacity-100"
                  }`}
                  onClick={() => closeTab(index)}
                >
                  <X aria-hidden size={12} strokeWidth={1.75} />
                </button>
              </div>
            )
          })}
        </div>

        <div
          aria-hidden="true"
          className="w-[74px] shrink-0"
          style={{ marginRight: "var(--heph-edge-extra, 0px)" }}
        />
      </header>
      {activeTab ? (
        <Preview
          ctx={ctx}
          locale={locale}
          key={activeTab.path}
          workspaceId={workspaceId}
          threadId={threadId}
          {...activeTab}
        />
      ) : (
        <>
          <div className="flex shrink-0 items-center gap-1.5 px-3 pb-2 pt-3">
            <label className="flex min-w-0 flex-1 items-center gap-2 rounded-[9px] bg-surface px-2.5 shadow-hairline transition-shadow focus-within:shadow-[0_0_0_1.5px_var(--focus-ring)]">
              <Search
                aria-hidden
                size={14}
                strokeWidth={1.75}
                className="shrink-0 text-ink-muted"
              />
              <input
                type="search"
                data-bare-input=""
                aria-label={labels.filterPlaceholder}
                placeholder={labels.filterPlaceholder}
                className="h-[34px] min-w-0 flex-1 bg-transparent text-[13px] text-ink-primary outline-none placeholder:text-ink-placeholder"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                onCompositionStart={() => setComposing(true)}
                onCompositionEnd={() => setComposing(false)}
                onKeyDown={(event) => {
                  if (composing || isImeCompositionKey(event)) {
                    event.stopPropagation()
                    return
                  }
                  if (event.key === "Enter" && files?.[0])
                    openFile(files[0].path)
                }}
              />
            </label>
            <button
              type="button"
              aria-label={labels.refresh}
              title={labels.refresh}
              className={actionStyle}
              onClick={tree.refresh}
              hidden={!!query.trim()}
            >
              <RefreshCw aria-hidden size={14} />
            </button>
            <FileActions
              ctx={ctx}
              target={{
                workspaceId,
                threadId,
                compact: true,
                testId: "files-open-in-menu",
              }}
            />
          </div>
          <div className="min-h-0 flex-1 overflow-auto px-2.5 pb-2.5">
            {!query.trim() ? (
              <div role="tree" aria-label={labels.tabLabel}>
                {renderDirectory("", 0)}
              </div>
            ) : (
              error ||
              (!files
                ? labels.loading
                : files.length === 0
                  ? labels.empty
                  : files.map(({ path, name }) => (
                      <button
                        type="button"
                        key={path}
                        title={path}
                        aria-label={path}
                        className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-hover"
                        onClick={() => openFile(path)}
                      >
                        <FileIcon name={name} />
                        <span className="truncate text-ink-primary">
                          {name}
                        </span>
                        {path.includes("/") && (
                          <span
                            className="min-w-0 truncate text-ink-muted"
                            dir="rtl"
                          >
                            <bdi>{path.slice(0, path.lastIndexOf("/"))}</bdi>
                          </span>
                        )}
                      </button>
                    )))
            )}
          </div>
        </>
      )}
    </div>
  )
}

const actionStyle =
  "inline-flex size-7 shrink-0 items-center justify-center rounded-md hover:bg-hover aria-pressed:bg-accent-soft"

function Preview({
  ctx,
  locale,
  workspaceId,
  threadId,
  path,
  line,
}: Props & FileTab) {
  const { rpc: client, toast } = ctx
  const labels = messages[locale]
  const [file, setFile] = useState<WorkspaceFileContent>()
  const [error, setError] = useState("")
  const [markdown, setMarkdown] = useState(false)
  useEffect(() => {
    let active = true
    client
      .call<WorkspaceFileContent>("workspace.readFile", {
        workspaceId,
        threadId,
        path,
      })
      .then(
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
  }, [client, workspaceId, threadId, path])
  async function copyPath() {
    try {
      await navigator.clipboard.writeText(path)
      toast.show({ title: labels.copiedToClipboard, tone: "done" })
    } catch {
      toast.show({ title: labels.requestFailed, tone: "fail" })
    }
  }
  return (
    <section className="flex min-h-0 flex-1 flex-col">
      <div className="flex h-9 shrink-0 items-center gap-1 border-b border-hairline bg-surface px-3 text-xs">
        {path.includes("/") ? (
          <span
            className="min-w-0 flex-1 truncate font-mono text-ink-primary"
            title={path}
          >
            {path}
          </span>
        ) : (
          <div className="flex-1" />
        )}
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
          onClick={() =>
            void ctx.actions
              .invoke("composer.insertText", { text: `@${path} ` })
              .catch(() =>
                toast.show({ title: labels.requestFailed, tone: "fail" }),
              )
          }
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
        <FileActions
          ctx={ctx}
          target={{ workspaceId, threadId, path, compact: true }}
        />
      </div>
      {!file ? (
        <p className="break-words p-3">{error || labels.loading}</p>
      ) : (
        <FilePreview
          ctx={ctx}
          target={{ workspaceId, threadId, path, line, file }}
        >
          {file.kind === "image" ? (
            <div className="grid min-h-0 flex-1 place-items-center overflow-auto p-3">
              <img
                className="max-h-full max-w-full object-contain"
                alt={path}
                src={ctx.resourceUrl(file.previewUrl)}
              />
            </div>
          ) : file.kind === "binary" ? (
            <div className="m-3 flex flex-col items-center gap-2 overflow-auto rounded-lg bg-subtle p-4 text-center">
              <FileBox size={24} />
              {labels.binaryNotice}
              <span className="text-ink-muted">{file.mimeType}</span>
            </div>
          ) : (
            <>
              {file.truncated && (
                <p className="bg-subtle px-3 py-1.5 text-ink-muted">
                  {labels.truncatedNotice}
                </p>
              )}
              {markdown ? (
                <div className="min-h-0 flex-1 overflow-auto p-3">
                  {renderMarkdown(file.content, {
                    ctx,
                    workspaceId,
                    threadId,
                    path,
                    locale,
                  })}
                </div>
              ) : (
                <Source content={file.content} line={line} />
              )}
            </>
          )}
        </FilePreview>
      )}
    </section>
  )
}
