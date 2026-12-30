// A first word with a second slash is a path, not a command.
// Antigravity (`agy`) executes slash commands found anywhere in the prompt,
// so a word joiner keeps quoted ones inert.
const QUOTED_SLASH_COMMAND = /(?<=^|\s)\/(?!\u2060)(?=[^\s/]+(?:\s|$))/gu

export function quoteSlashCommands(text: string): string {
  return text.replace(QUOTED_SLASH_COMMAND, "/\u2060")
}

// Shared by the runtime and its channel-bus consumer. Match attributes too.
const reserved =
  /<\/?(?:quoted_room_history|inherited_(?:fork_)?context|context_handoff|owner_request|task_contract|reference_context|steering_feedback|daemon_notification|lead_relay(?:_note)?|attached_files|agent_persona)(?=[\s>/]|$)|<\/?(?:bot|project)_memory\b/gi

export function escapePromptTags(text: string): string {
  return text.replace(reserved, (tag) => `<\\${tag.slice(1)}`)
}
