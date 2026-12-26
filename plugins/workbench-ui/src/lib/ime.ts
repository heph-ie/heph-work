/**
 * CJK IME composition guard (Red Line #6). Confirms an IME selection
 * (`Enter` while composing) must never submit text.
 *
 * Covers all three browser signals:
 * - `isComposing`: standard composition flag,
 * - `keyCode === 229`: legacy WebKit/Chromium composition keycode,
 * - `key === "Process"`: IE/legacy Edge composition key name.
 */
export interface KeyEventLike {
  isComposing?: boolean
  nativeEvent?: {
    isComposing?: boolean
    keyCode?: number
    key?: string
  }
  keyCode?: number
  key?: string
}

export function isImeCompositionKey(event: KeyEventLike): boolean {
  return (
    event.isComposing === true ||
    event.nativeEvent?.isComposing === true ||
    event.keyCode === 229 ||
    event.nativeEvent?.keyCode === 229 ||
    event.key === "Process" ||
    event.nativeEvent?.key === "Process"
  )
}
