import {
  type AgentProfile,
  type HostToolsPolicy,
  isBotProfile,
  isProjectWorkspace,
} from "@heph/protocol"
import {
  Button,
  ConfirmDialog,
  DropdownMenu,
  Select,
  SettingsCard,
  SettingsRow,
  Switch,
} from "@heph/ui"
import { Archive, ArchiveRestore, Ellipsis, Plus, Trash2 } from "lucide-react"
import { useState } from "react"
import { useApp } from "../app-context.js"
import { BotEditorDialog } from "../components/BotEditorDialog.js"
import { SettingsPage } from "../components/SettingsPage.js"
import { useStore } from "../hooks.js"
import {
  accessLevelLabel,
  readDefaultAccessLevel,
  readDefaultHostToolsPolicy,
  writeDefaultAccessLevel,
  writeDefaultHostToolsPolicy,
} from "../lib/permissions.js"
import { engineLabel, upsertEntity } from "../lib/project-helpers.js"
import { useBotHome } from "../lib/useBotHome.js"
import { useBotPinItem } from "../lib/useBotPinItem.js"
import { AgentAvatar } from "../primitives/AgentAvatar.js"
import { PermissionDefault } from "./AgentLaunchSettings.js"

type ProfileAction = "archive" | "unarchive" | "remove"

export function SettingsAgentsView() {
  const { client, stores, t } = useApp()
  const { openBotHome } = useBotHome()
  const botPinItem = useBotPinItem()
  const [showArchived, setShowArchived] = useState(false)
  const workspaces = useStore(stores.workspace)
  const profiles = Map.groupBy(
    useStore(stores.agent).filter(
      (a) => isBotProfile(a) && (showArchived || !a.archivedAt),
    ),
    (agent) => agent.workspaceId ?? undefined,
  )
  const globals = profiles.get(undefined) ?? []
  const [editor, setEditor] = useState<AgentProfile | "create">()
  const [pending, setPending] = useState<{
    agent: AgentProfile
    action: ProfileAction
  }>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const labels = {
    archive: t.archiveAgent,
    unarchive: t.unarchiveAgent,
    remove: t.deleteAgent,
  }
  async function confirmAction() {
    if (busy || !pending) return
    const { agent, action } = pending
    setBusy(true)
    setError("")
    try {
      const updated = await client.call<AgentProfile>(`agent.${action}`, {
        agentId: agent.id,
      })
      stores.agent.set((prev) =>
        action === "remove"
          ? prev.filter((a) => a.id !== agent.id)
          : upsertEntity(prev, updated),
      )
      setPending(undefined)
    } catch (error) {
      setError(String(error))
    } finally {
      setBusy(false)
    }
  }
  function renderRow(agent: AgentProfile) {
    const action = agent.archivedAt ? "unarchive" : "archive"
    const Icon = agent.archivedAt ? ArchiveRestore : Archive
    const worker = agent.botConfig?.worker
    const summary = [
      engineLabel({ id: agent.providerId }),
      agent.defaultModel ?? t.cliDefaultOption,
      accessLevelLabel(agent.permissionPolicy, t),
      agent.botConfig?.codeWork === "workers"
        ? `${t.workAgent} · ${worker ? engineLabel({ id: worker.providerId }) : t.autoWorker}`
        : undefined,
    ]
      .filter(Boolean)
      .join(" · ")
    return (
      <div key={agent.id} className="flex items-center gap-3 px-4 py-3">
        <AgentAvatar {...agent} size="lg" />
        <div className="min-w-0 flex-1">
          <div className="flex items-baseline gap-2">
            <strong className="truncate font-medium" title={agent.name}>
              {agent.name}
            </strong>
            {agent.archivedAt && (
              <span className="shrink-0 text-xs text-ink-muted">
                {t.archivedProfile}
              </span>
            )}
          </div>
          <p className="truncate text-xs text-ink-secondary" title={summary}>
            {summary}
          </p>
        </div>
        {!agent.archivedAt && (
          <Button
            size="sm"
            variant="ghost"
            aria-label={`${t.openBotHome} ${agent.name}`}
            onClick={() => void openBotHome(agent.id)}
          >
            {t.openBotHome}
          </Button>
        )}
        <Button
          size="sm"
          variant="ghost"
          aria-label={`${t.editAgent} ${agent.name}`}
          onClick={() => setEditor(agent)}
        >
          {t.editProfile}
        </Button>
        <DropdownMenu
          trigger={<Ellipsis size={16} aria-hidden />}
          align="right"
          ariaLabel={`${t.moreActions} ${agent.name}`}
          items={[
            ...(!agent.archivedAt ? [botPinItem(agent)] : []),
            {
              id: action,
              label: labels[action],
              icon: <Icon size={14} />,
              onSelect: () => setPending({ agent, action }),
            },
            {
              id: "remove",
              label: labels.remove,
              icon: <Trash2 size={14} />,
              destructive: true,
              onSelect: () => setPending({ agent, action: "remove" }),
            },
          ]}
        />
      </div>
    )
  }
  return (
    <SettingsPage
      id="settings-agents-view"
      title={t.agents}
      actions={
        <Button size="sm" variant="primary" onClick={() => setEditor("create")}>
          <Plus size={14} />
          {t.newAgent}
        </Button>
      }
    >
      <SettingsCard
        title={t.globalProfiles}
        actions={
          <div className="flex items-center gap-2 text-xs text-ink-secondary">
            {t.showArchived}
            <Switch
              ariaLabel={t.showArchived}
              checked={showArchived}
              onChange={setShowArchived}
            />
          </div>
        }
      >
        {!profiles.size && (
          <div className="px-4 py-8 text-center text-ink-muted">
            {t.noAgents}
          </div>
        )}
        {globals.map(renderRow)}
      </SettingsCard>
      {workspaces.filter(isProjectWorkspace).map((workspace) => {
        const group = profiles.get(workspace.id)
        return (
          group && (
            <SettingsCard key={workspace.id} title={workspace.name}>
              {group.map(renderRow)}
            </SettingsCard>
          )
        )
      })}
      <BotDefaults />
      {editor && (
        <BotEditorDialog
          agent={editor === "create" ? undefined : editor}
          close={() => setEditor(undefined)}
        />
      )}
      {pending && (
        <ConfirmDialog
          open
          title={`${labels[pending.action]} · ${pending.agent.name}`}
          description={
            error ? (
              <span role="alert" className="text-status-fail-fg">
                {error}
              </span>
            ) : pending.action === "remove" ? (
              t.deleteAgentHint
            ) : undefined
          }
          tone={pending.action === "remove" ? "danger" : "default"}
          confirmLabel={labels[pending.action]}
          cancelLabel={t.cancel}
          closeLabel={t.close}
          pending={busy}
          onCancel={() => {
            setPending(undefined)
            setError("")
          }}
          onConfirm={() => void confirmAction()}
        />
      )}
    </SettingsPage>
  )
}

function BotDefaults() {
  const { t } = useApp()
  const [level, setLevel] = useState(readDefaultAccessLevel)
  return (
    <details>
      <summary className="cursor-pointer text-label text-ink-secondary">
        {t.roleDefaults}
      </summary>
      <SettingsCard>
        <PermissionDefault
          level={level}
          testId="default-permission-policy"
          onChange={(next) => {
            writeDefaultAccessLevel(next)
            setLevel(next)
          }}
        />
        <HostToolsDefault />
      </SettingsCard>
    </details>
  )
}
function HostToolsDefault() {
  const { t } = useApp()
  const [tools, setTools] = useState(readDefaultHostToolsPolicy)
  const toolsOptions = [
    { value: "agent", label: t.hostToolsAgent },
    { value: "host", label: t.hostToolsHost },
  ] as const

  return (
    <SettingsRow
      label={t.defaultHostToolsPolicy}
      description={t.hostToolsPolicyDesc}
    >
      <Select<HostToolsPolicy>
        testId="default-host-tools-policy"
        ariaLabel={t.defaultHostToolsPolicy}
        options={toolsOptions}
        value={tools}
        onChange={(next) => {
          writeDefaultHostToolsPolicy(next)
          setTools(next)
        }}
      />
    </SettingsRow>
  )
}
