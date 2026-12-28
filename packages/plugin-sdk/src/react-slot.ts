import type { HephClientContext } from "./client.js"

// Use the host's React instance. The SDK also runs in non-React hosts.
type SlotRuntime = Pick<
  HephClientContext["runtime"],
  "react" | "reactDOMClient"
>
interface SlotRoot {
  render(node: unknown): void
  unmount(): void
}

export function mountReactSlot(
  runtime: SlotRuntime,
  container: HTMLElement,
  children: unknown,
  {
    fallback = null,
    onError = console.error,
  }: {
    fallback?: unknown
    onError?: (error: unknown) => void
  } = {},
): () => void {
  const { Component, createElement } = runtime.react as {
    Component: new () => { props: { children: unknown } }
    createElement: (type: unknown, props: null, children: unknown) => unknown
  }
  const { createRoot } = runtime.reactDOMClient as {
    createRoot: (container: HTMLElement) => SlotRoot
  }
  class Boundary extends Component {
    state = { failed: false }
    static getDerivedStateFromError() {
      return { failed: true }
    }
    componentDidCatch(error: unknown) {
      onError(error)
    }
    render() {
      return this.state.failed ? fallback : this.props.children
    }
  }
  // Give every mount its own node so a quick remount cannot reuse a live root.
  const node = container.appendChild(
    container.ownerDocument.createElement("div"),
  )
  node.style.display = "contents"
  let root: SlotRoot | undefined
  let disposed = false
  function dispose() {
    if (disposed) return
    disposed = true
    // Parent React may still be committing this effect's cleanup.
    queueMicrotask(() => {
      try {
        root?.unmount()
      } catch (error) {
        onError(error)
      } finally {
        node.remove()
      }
    })
  }
  try {
    root = createRoot(node)
    root.render(createElement(Boundary, null, children))
  } catch (error) {
    dispose()
    throw error
  }
  return dispose
}
