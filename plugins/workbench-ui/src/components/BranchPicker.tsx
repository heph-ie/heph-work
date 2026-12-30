import { Button, Input } from "@heph/ui"
import { Check, Plus } from "lucide-react"
import { useEffect, useState } from "react"
import { useApp } from "../app-context.js"

interface Branches {
  current: string | null
  local: { name: string; worktreePath: string | null }[]
  remote: { name: string; sha: string }[]
}

export function BranchPicker({
  workspaceId,
  threadId,
  managed,
  disabled,
  revision,
  canCreate,
  onSelect,
}: {
  workspaceId: string
  threadId: string
  managed: boolean
  disabled: boolean
  revision: number
  canCreate: boolean
  onSelect: (name: string, create: boolean) => Promise<boolean>
}) {
  const { client, t } = useApp()
  const labels = t.branchPopover
  const [query, setQuery] = useState("")
  const [draft, setDraft] = useState<string>()
  const [result, setResult] = useState<{
    revision: number
    branches?: Branches
    error?: string
  }>()
  const { branches, error } = result?.revision === revision ? result : {}
  useEffect(() => {
    const generation = client.endpointGeneration
    let active = true
    const current = () => active && generation === client.endpointGeneration
    void client
      .call<Branches>("worktree.branches", { workspaceId, threadId })
      .then(
        (data) => {
          if (current()) setResult({ revision, branches: data })
        },
        (cause) => {
          if (current()) setResult({ revision, error: String(cause) })
        },
      )
    return () => {
      active = false
    }
  }, [client, workspaceId, threadId, revision])

  const matches = ({ name }: { name: string }) =>
    name.toLowerCase().includes(query.trim().toLowerCase())
  const local = branches?.local.filter(matches) ?? []
  const remote = branches?.remote.filter(matches) ?? []
  const name = draft?.trim()
  const ready =
    !disabled &&
    canCreate &&
    branches &&
    name &&
    !branches.local.some((b) => b.name === name)
  async function create() {
    if (ready && name && (await onSelect(name, true))) {
      setDraft(undefined)
      setQuery("")
    }
  }
  return (
    <div className="space-y-1">
      {managed && <p className="text-ink-muted">{labels.managed}</p>}
      {draft === undefined ? (
        <div className="flex items-center gap-1">
          <Input
            size="sm"
            type="search"
            aria-label={labels.search}
            placeholder={labels.search}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <Button
            size="sm"
            variant="ghost"
            aria-label={labels.create}
            title={labels.create}
            disabled={disabled || !canCreate || !branches}
            onClick={() => setDraft(query.trim())}
          >
            <Plus size={14} />
          </Button>
        </div>
      ) : (
        <>
          <Input
            size="sm"
            ref={focusName}
            aria-label={labels.name}
            placeholder={labels.name}
            value={draft}
            disabled={disabled}
            onChange={(e) => setDraft(e.target.value)}
            onEnter={(e) => {
              e.preventDefault()
              void create()
            }}
          />
          <div className="flex gap-1">
            <Button size="sm" disabled={!ready} onClick={() => void create()}>
              {managed ? labels.create : labels.createSwitch}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              disabled={disabled}
              onClick={() => setDraft(undefined)}
            >
              {t.cancel}
            </Button>
          </div>
        </>
      )}
      {error ? (
        <p role="alert" className="break-words text-status-fail-fg">
          {error}
        </p>
      ) : !branches ? (
        t.loading
      ) : (
        <div className="max-h-44 overflow-auto">
          {!local.length && !remote.length && (
            <p className="p-2 text-ink-muted">{labels.empty}</p>
          )}
          {!!local.length && (
            <h4 className="px-2 py-1 text-ink-muted">{labels.localBranches}</h4>
          )}
          {local.map(({ name, worktreePath }) => {
            const current = name === branches.current
            const occupied = !current && worktreePath
            return (
              <button
                key={name}
                type="button"
                aria-current={current}
                title={occupied ? `${labels.occupied} · ${worktreePath}` : name}
                className="flex w-full items-center gap-2 rounded px-2 py-1 text-left text-ink-primary enabled:hover:bg-hover disabled:text-ink-muted aria-current:text-ink-primary"
                disabled={
                  current ||
                  !!occupied ||
                  disabled ||
                  managed ||
                  draft !== undefined
                }
                onClick={() => void onSelect(name, false)}
              >
                <span className="flex-1 truncate font-mono">{name}</span>
                {current && <Check size={13} />}
                {occupied && (
                  <span className="rounded px-1 shadow-hairline">
                    {labels.occupied}
                  </span>
                )}
              </button>
            )
          })}
          {!!remote.length && (
            <h4 className="px-2 py-1 text-ink-muted">
              {labels.remoteBranches}
            </h4>
          )}
          {remote.map(({ name, sha }) => (
            <div
              key={name}
              title={name}
              className="flex gap-2 px-2 py-1 font-mono"
            >
              <span className="flex-1 truncate">{name}</span>
              <span className="text-ink-muted">{sha.slice(0, 8)}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

function focusName(input: HTMLInputElement | null) {
  input?.select()
}
