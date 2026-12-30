/** Wake immediately when cancelled. Check ownership again before dispatch. */
export function delay(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(finish, ms)
    function finish() {
      clearTimeout(timer)
      signal.removeEventListener("abort", finish)
      resolve()
    }
    if (signal.aborted) finish()
    else signal.addEventListener("abort", finish, { once: true })
  })
}
