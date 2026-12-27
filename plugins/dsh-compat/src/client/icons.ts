import type { FrontendRuntime } from "./module-registry.js"

export function withIcons<T extends object>(
  { react, icons: library }: FrontendRuntime,
  primitives: T,
) {
  const aliases = {
    CheckOutline: [16, library.Check],
    ChevronDownOutline: [14, library.ChevronDown],
    ChevronLeftOutline: [14, library.ChevronLeft],
    ChevronRightOutline: [14, library.ChevronRight],
    ChevronUpOutline: [14, library.ChevronUp],
    CloseOutline: [16, library.X],
    CodeOutline: [16, library.Code],
    CopyOutline: [16, library.Copy],
    CordisPluginOutline: [14, library.Puzzle],
    DownloadOutline: [16, library.Download],
    FolderOpen: [16, library.FolderOpen],
    FullscreenOutline: [16, library.Maximize],
    LinkOutline: [14, library.Link],
    LoadingOutline: [16, library.LoaderCircle],
    QuestionOutline: [14, library.CircleHelp],
    RefreshOutline: [14, library.RefreshCw],
    SearchOutline: [16, library.Search],
    Sparkle: [16, library.Sparkle],
    WarningOutline: [16, library.TriangleAlert],
  } as const
  const h = react.createElement
  function icon(defaultSize: number, Glyph?: typeof library.Check) {
    return ({
      size = defaultSize,
      className,
    }: {
      size?: number
      className?: string
    }) =>
      Glyph
        ? h(
            Glyph,
            { size, className, strokeWidth: 1.75, "aria-hidden": true },
            Glyph === library.LoaderCircle &&
              h("animateTransform", {
                attributeName: "transform",
                type: "rotate",
                from: "0 12 12",
                to: "360 12 12",
                dur: "1s",
                repeatCount: "indefinite",
              }),
          )
        : h("svg", {
            width: size,
            height: size,
            className,
            "aria-hidden": true,
          })
  }
  const icons: Record<string, ReturnType<typeof icon>> = {}
  for (const [name, [size, d]] of Object.entries(aliases)) {
    const component = icon(size, d)
    icons[`Icon${name}Regular`] = component
    icons[`Icon${name}${size}`] = component
  }
  const empty = icon(16)
  const warned = new Set<string>()
  return new Proxy(
    { ...primitives, ...icons },
    {
      get(target, key, receiver) {
        if (
          typeof key === "string" &&
          key.startsWith("Icon") &&
          !Object.hasOwn(target, key)
        ) {
          if (!warned.has(key)) {
            console.warn(`Unknown DSH icon "${key}"`)
            warned.add(key)
          }
          return empty
        }
        return Reflect.get(target, key, receiver)
      },
    },
  )
}
