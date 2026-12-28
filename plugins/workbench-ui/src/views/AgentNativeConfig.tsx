import { Button, Dialog, StatusBadge, Textarea } from "@heph/ui"
import { Copy, FileCode, RefreshCw } from "lucide-react"
import { useRef, useState } from "react"
import { useApp } from "../app-context.js"
import { maskSensitiveConfig, secretMask } from "../lib/secret-mask.js"
import { showSettingsSaved } from "./settings-saved.js"

interface NativeFile {
  exists: boolean
  content: string
}

export function AgentNativeConfig({
  agent,
  exists,
  onExistsChange,
}: {
  agent: { id: string; nativeConfigPath?: string }
  exists: boolean | undefined
  onExistsChange: (exists: boolean) => void
}) {
  const { client, t, toast } = useApp()
  const { id, nativeConfigPath: path } = agent
  const [open, setOpen] = useState(false)
  const [file, setFile] = useState<NativeFile>()
  const [draft, setDraft] = useState<string>()
  const [busy, setBusy] = useState("")
  const [error, setError] = useState("")
  const request = useRef(0)
  if (!path) return null

  const preview =
    file && draft === undefined ? maskSensitiveConfig(file.content) : undefined

  function close() {
    if (busy === "write") return
    request.current++
    setOpen(false)
    setFile(undefined)
    setDraft(undefined)
  }

  async function read() {
    const current = ++request.current
    setOpen(true)
    setDraft(undefined)
    setFile(undefined)
    setBusy("read")
    setError("")
    try {
      const data = await client.call<NativeFile>("acp.readNativeConfig", { id })
      if (current !== request.current) return
      onExistsChange(data.exists)
      setFile(data)
    } catch {
      if (current === request.current) setError(t.failed)
    } finally {
      if (current === request.current) setBusy("")
    }
  }

  async function copy(text: string) {
    setError("")
    try {
      await navigator.clipboard.writeText(text)
      toast.show({ title: t.copied, tone: "done" })
    } catch {
      setError(t.failed)
    }
  }

  async function save(content: string) {
    setBusy("write")
    setError("")
    try {
      await client.call("acp.writeNativeConfig", { id, content })
      setFile({ content, exists: true })
      onExistsChange(true)
      setDraft(undefined)
      showSettingsSaved(toast, t.saved)
    } catch (e) {
      setError(String(e))
    } finally {
      setBusy("")
    }
  }

  return (
    <div className="flex flex-wrap items-center gap-2 border-t-[0.5px] border-hairline pt-3">
      <code
        className="min-w-0 truncate font-mono text-xs text-ink-secondary"
        title={path}
      >
        {path}
      </code>
      {exists !== undefined && (
        <StatusBadge
          kind={exists ? "done" : "idle"}
          label={exists ? t.nativeConfigExists : t.nativeConfigMissing}
        />
      )}
      <Button
        className="ml-auto"
        size="icon-sm"
        aria-label={t.viewNativeConfig}
        title={t.viewNativeConfig}
        variant="secondary"
        data-testid="acp-native-config-toggle"
        onClick={read}
      >
        <FileCode size={14} />
      </Button>
      <Dialog
        open={open}
        onClose={close}
        size="lg"
        title={t.nativeConfigFile}
        closeLabel={t.close}
      >
        <div className="space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <code className="min-w-0 flex-1 break-all font-mono text-xs text-ink-secondary">
              {path}
            </code>
            <Button
              size="icon-sm"
              aria-label={t.copyPath}
              title={t.copyPath}
              variant="ghost"
              onClick={() => copy(path)}
            >
              <Copy size={14} />
            </Button>
            <Button
              size="icon-sm"
              aria-label={t.reloadNativeConfig}
              title={t.reloadNativeConfig}
              variant="secondary"
              disabled={!!busy}
              onClick={read}
            >
              <RefreshCw size={14} />
            </Button>
          </div>
          {busy === "read" && (
            <p className="text-xs text-ink-secondary">{t.loading}</p>
          )}
          {file && preview && (
            <>
              <pre
                data-testid="acp-native-config-preview"
                className="max-h-[50vh] min-h-24 overflow-auto whitespace-pre-wrap break-all rounded-md bg-canvas p-3 font-mono text-xs"
              >
                {preview.masked}
              </pre>
              <div className="flex flex-wrap items-center justify-end gap-2">
                {preview.redactedCount > 0 && (
                  <span className="mr-auto text-xs text-ink-secondary">
                    {t.nativeConfigMasked}
                  </span>
                )}
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => copy(preview.masked)}
                >
                  {t.copyMasked}
                </Button>
                <Button
                  size="sm"
                  variant="secondary"
                  data-testid="acp-native-config-reveal"
                  onClick={() => setDraft(file.content)}
                >
                  {t.nativeConfigReveal}
                </Button>
              </div>
            </>
          )}
          {file && draft !== undefined && (
            <>
              <Textarea
                aria-label={t.nativeConfigFile}
                mono
                className="h-[40vh]"
                spellCheck={false}
                disabled={!!busy}
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
              />

              <div className="flex justify-end gap-2">
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={!!busy}
                  onClick={() => {
                    setDraft(undefined)
                    setError("")
                  }}
                >
                  {t.nativeConfigHide}
                </Button>
                <Button
                  variant="primary"
                  size="sm"
                  data-testid="save-native-config-button"
                  disabled={
                    !!busy ||
                    draft === file.content ||
                    draft.includes(secretMask)
                  }
                  onClick={() => save(draft)}
                >
                  {t.save}
                </Button>
              </div>
            </>
          )}
          {error && (
            <p role="alert" className="text-status-fail-fg">
              {error}
            </p>
          )}
        </div>
      </Dialog>
    </div>
  )
}
