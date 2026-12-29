export const HEPH_INSERT_COMPOSER_QUOTE_EVENT = "heph:insert-composer-quote"
export const HEPH_OPEN_WORKSPACE_FILE_EVENT = "heph:open-workspace-file"

declare global {
  interface WindowEventMap {
    [HEPH_INSERT_COMPOSER_QUOTE_EVENT]: CustomEvent<{
      text: string
      threadId?: string
    }>
    [HEPH_OPEN_WORKSPACE_FILE_EVENT]: CustomEvent<{
      path: string
      line?: number
    }>
  }
}

export function dispatchInsertComposerQuote(text: string, threadId?: string) {
  window.dispatchEvent(
    new CustomEvent(HEPH_INSERT_COMPOSER_QUOTE_EVENT, {
      detail: threadId ? { text, threadId } : { text },
    }),
  )
}

export function dispatchOpenWorkspaceFile(path: string, line?: number) {
  window.dispatchEvent(
    new CustomEvent(HEPH_OPEN_WORKSPACE_FILE_EVENT, {
      detail: line === undefined ? { path } : { path, line },
    }),
  )
}
