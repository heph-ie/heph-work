// Shared by the runtime and its channel-bus consumer. Match attributes too.
const reserved =
  /<\/?(?:quoted_room_history|inherited_(?:fork_)?context|context_handoff|owner_request|task_contract|reference_context|steering_feedback|daemon_notification|lead_relay(?:_note)?|attached_files|agent_persona)(?=[\s>/]|$)|<\/?(?:bot|project)_memory\b/gi

export function escapePromptTags(text: string): string {
  return text.replace(reserved, (tag) => `<\\${tag.slice(1)}`)
}
