import type { HephClientContext } from "@heph/plugin-sdk/client"
import { Button, SegmentedControl } from "@heph/ui"
import { useState } from "react"
import type { ImageDiff as ImageSnapshot } from "./image-diff.js"
import "./image-viewer.css"

const sides = ["before", "after"] as const
type Mode = "pair" | "overlay" | "slider"

function size(bytes: number) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / 1024 ** 2).toFixed(1)} MiB`
}

export function ImageDiff({
  ctx,
  image,
  onRefresh,
}: {
  ctx: HephClientContext
  image: ImageSnapshot
  onRefresh: () => void
}) {
  const zh = ctx.workbench.getSnapshot().locale === "zh-CN"
  const labels = {
    before: zh ? "更改前" : "Before",
    after: zh ? "更改后" : "After",
  }
  const [mode, setMode] = useState<Mode>("pair")
  const [opacity, setOpacity] = useState(50)
  const [position, setPosition] = useState(50)
  const [failedHandle, setFailedHandle] = useState<string>()
  const { before, after, handle } = image
  const pair = mode === "pair" || !before || !after

  // Preserve the relative scale of revisions even when a resize changed both axes.
  const width = Math.max(before?.width ?? 1, after?.width ?? 1)
  const height = Math.max(before?.height ?? 1, after?.height ?? 1)
  return (
    <figure className="hgd-image">
      {before && after && (
        <SegmentedControl<Mode>
          ariaLabel={zh ? "图片对比" : "Image comparison"}
          value={mode}
          onChange={setMode}
          options={[
            { value: "pair", label: zh ? "并排" : "Side-by-side" },
            { value: "overlay", label: zh ? "叠加" : "Overlay" },
            { value: "slider", label: zh ? "滑块" : "Slider" },
          ]}
        />
      )}
      <div className="hgd-image-grid" data-pair={pair}>
        {sides.map((side) => {
          const revision = image[side]
          if (!revision) return null
          const left = side === "before"
          const clipPath =
            mode === "slider" && !pair
              ? left
                ? `inset(0 ${100 - position}% 0 0)`
                : `inset(0 0 0 ${position}%)`
              : undefined
          return (
            <div
              key={side}
              className="hgd-image-layer"
              style={{ aspectRatio: `${width} / ${height}`, clipPath }}
            >
              <img
                alt={`${labels[side]} · ${image.path}`}
                src={ctx.resourceUrl(
                  `/api/git-image?${new URLSearchParams({ handle, side })}`,
                )}
                draggable={false}
                onError={() => setFailedHandle(handle)}
                style={{
                  width: `${(100 * revision.width) / width}%`,
                  height: `${(100 * revision.height) / height}%`,
                  opacity:
                    mode === "overlay" && !pair && !left ? opacity / 100 : 1,
                }}
              />
            </div>
          )
        })}
        {!pair && mode === "slider" && (
          <div className="hgd-image-curtain">
            <span style={{ left: `${position}%` }} />
            <input
              type="range"
              aria-label={zh ? "分隔线位置" : "Divider position"}
              value={position}
              onChange={(event) =>
                setPosition(event.currentTarget.valueAsNumber)
              }
            />
          </div>
        )}
      </div>
      <figcaption>
        {sides.map((side) => {
          const revision = image[side]
          return (
            revision && (
              <div key={side}>
                {labels[side]}
                <span>
                  {revision.width} × {revision.height} ·{" "}
                  {size(revision.sizeBytes)}
                </span>
              </div>
            )
          )
        })}
      </figcaption>
      {!pair && mode === "overlay" && (
        <label>
          {zh ? "不透明度" : "Opacity"}
          <input
            type="range"
            value={opacity}
            onChange={(event) => setOpacity(event.currentTarget.valueAsNumber)}
          />
          <output>{opacity}%</output>
        </label>
      )}
      {failedHandle === handle && (
        <div role="alert">
          {zh ? "无法加载图片" : "Image unavailable"}
          <Button size="sm" onClick={onRefresh}>
            {zh ? "刷新" : "Refresh"}
          </Button>
        </div>
      )}
    </figure>
  )
}
