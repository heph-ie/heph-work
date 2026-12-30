import { Plug } from "lucide-react"

export type SlashSource = "agent" | "skill" | "mcp" | "plugin"

export function SlashCommandPill({
  name,
  source,
}: {
  name: string
  source?: SlashSource
}) {
  const tone =
    source === "skill"
      ? "bg-status-warn text-status-warn-fg"
      : source === "mcp"
        ? "bg-status-done text-status-done-fg"
        : "bg-accent-soft text-accent-text"
  return (
    <span
      data-slash-command={name}
      className={`inline-flex items-center gap-1 rounded-full px-1.5 py-px font-mono text-xs font-medium shadow-hairline ${tone}`}
    >
      {source === "mcp" && (
        <Plug aria-hidden className="shrink-0" size={12} strokeWidth={1.75} />
      )}
      /{name}
    </span>
  )
}
