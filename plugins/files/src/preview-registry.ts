import type {
  FilePreviewerSpec,
  FilePreviewTarget,
} from "@heph/plugin-sdk/client"

const priority = { extension: 3, builtin: 2, fallback: 1 }

function matches(pattern: string, path: string) {
  const uri = pattern.startsWith("heph://")
  const glob = pattern
    .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*?/g, (star) => (star === "**" ? ".*" : "[^/]*"))
  const prefix = uri || pattern.startsWith("/") ? "^" : "(?:^|/)"
  return new RegExp(`${prefix}${glob}$`, "is").test(
    uri ? `heph://file/${path}` : `/${path}`,
  )
}

export function resolvePreviewer(
  specs: readonly FilePreviewerSpec[],
  target: FilePreviewTarget,
) {
  let winner: FilePreviewerSpec | undefined
  let bestRank = 0
  let bestLength = -1
  for (const spec of specs) {
    const rank = priority[spec.priority ?? "extension"]
    if (rank < bestRank) continue
    let length = spec.patterns ? -1 : 0
    for (const pattern of spec.patterns ?? []) {
      if (pattern && matches(pattern, target.path))
        length = Math.max(length, pattern.length)
    }
    if (length < 0 || (rank === bestRank && length <= bestLength)) continue
    try {
      if (spec.canPreview && !spec.canPreview(target)) continue
    } catch {
      continue
    }
    winner = spec
    bestRank = rank
    bestLength = length
  }
  return winner
}
