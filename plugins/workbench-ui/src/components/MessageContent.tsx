import type { ArtifactRef, Message, Turn } from "@heph/protocol"
import type { StatusKind } from "@heph/ui"
import { type ReactNode, useCallback } from "react"
import type { MessageRendererSpec } from "../client-kernel.js"
import {
  MarkdownImage,
  type MarkdownOptions,
  resolveImageSrc,
} from "../lib/markdown.js"
import type { MessageCard } from "../stores.js"
import { SlotMount } from "./SlotMount.js"

export function statusOfTurn(turn: Turn | undefined): StatusKind | null {
  if (!turn) {
    return null
  }
  switch (turn.status) {
    case "running":
      return "running"
    case "waiting_gate":
      return "needs-you"
    case "completed":
      return "done"
    case "failed":
      return "failed"
    case "queued":
      return "queued"
    case "cancelled":
      return "idle"
    default:
      return "idle"
  }
}

function isImageArtifact(artifact: ArtifactRef) {
  return (
    artifact.kind.toLowerCase() === "image" ||
    /\.(png|jpe?g|gif|webp|avif|svg)$/i.test(artifact.uri.split(/[?#]/)[0])
  )
}

export function imageAttachments(
  options: MarkdownOptions,
  artifacts: readonly ArtifactRef[],
  seen: Set<string>,
  message?: Message,
  turn?: Turn,
) {
  const blocks: ReactNode[] = []
  const ids = new Set([
    ...(message?.artifactIds ?? []),
    ...(turn?.artifactIds ?? []),
  ])
  for (const artifact of artifacts) {
    if (!ids.has(artifact.id) && !(turn && artifact.turnId === turn.id))
      continue
    if (!isImageArtifact(artifact)) continue
    const path = resolveImageSrc(artifact.uri, options.basePath)?.localPath
    if (path && seen.has(path)) continue
    if (path) seen.add(path)
    blocks.push(
      <MarkdownImage
        key={artifact.id}
        src={`/api/artifacts/${encodeURIComponent(artifact.id)}/content`}
        localPath={path ?? artifact.uri}
        alt={artifact.label}
        compact
        onOpenImage={options.onOpenImage}
      />,
    )
  }
  return blocks
}

export function matchCard(
  renderers: readonly MessageRendererSpec[],
  kind: MessageCard["kind"],
  name: string,
) {
  return renderers.find(
    ({ match }) =>
      match && "kind" in match && match.kind === kind && match.name === name,
  )
}

export function RenderedMessage({
  renderer,
  message,
  card,
}: {
  renderer: MessageRendererSpec
  message: Message
  card?: MessageCard
}) {
  const mount = useCallback(
    (node: HTMLElement) =>
      renderer.render(node, card ? { ...message, card } : message),
    [renderer, message, card],
  )
  return <SlotMount mount={mount} />
}
