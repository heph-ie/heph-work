import type {
  AgentAvatar as AgentAvatarModel,
  MorandiAvatarTone,
} from "@heph/protocol"
import { formatErrorMessage } from "@heph/ui"
import { Shuffle, Upload } from "lucide-react"
import { type ChangeEvent, useRef, useState } from "react"
import { useApp } from "../app-context.js"
import {
  AgentAvatar,
  avatarToneVar,
  hashTone,
  MORANDI_AVATAR_TONES,
  resolveAgentAvatar,
} from "../primitives/AgentAvatar.js"
import { Button } from "../primitives/Button.js"

const ALLOWED_UPLOAD_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/svg+xml",
])

type UploadedMimeType =
  "image/png" | "image/jpeg" | "image/webp" | "image/svg+xml"

export interface AvatarPickerProps {
  value: AgentAvatarModel | undefined
  providerId: string
  name: string
  onChange: (next: AgentAvatarModel) => void
}

function nextRandomSeed(previous: string): string {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const candidate =
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID().slice(0, 8)
        : Math.random().toString(36).slice(2, 10)
    if (candidate !== previous) {
      return candidate
    }
  }
  return `${previous}-1`
}

/**
 * Dual-mode avatar customizer: offline Notionists seed shuffling + 8 Morandi
 * tone swatches, plus custom image file upload (`POST /api/avatars`).
 */
export function AvatarPicker({
  value,
  providerId,
  name,
  onChange,
}: AvatarPickerProps) {
  const { client, t } = useApp()
  const inputRef = useRef<HTMLInputElement | null>(null)
  const [uploading, setUploading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const resolved = resolveAgentAvatar(value, name)
  const activeTone: MorandiAvatarTone = resolved.bgTone ?? hashTone(name)
  const currentSeed =
    resolved.kind === "notionists" ? resolved.seed : name.trim() || "agent"

  function handleShuffle() {
    setError(null)
    onChange({
      kind: "notionists",
      seed: nextRandomSeed(currentSeed),
      bgTone: activeTone,
    })
  }

  function handleToneSelect(tone: MorandiAvatarTone) {
    setError(null)
    if (value?.kind === "uploaded") {
      onChange({ ...value, bgTone: tone })
      return
    }
    onChange({
      kind: "notionists",
      seed: currentSeed,
      bgTone: tone,
    })
  }

  async function handleFileChange(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0]
    event.target.value = ""
    if (!file || uploading) {
      return
    }
    setUploading(true)
    setError(null)
    try {
      const uploaded = await client.uploadAvatar(file)
      if (!ALLOWED_UPLOAD_MIMES.has(uploaded.mimeType)) {
        throw new Error(`Unsupported avatar MIME type: ${uploaded.mimeType}`)
      }
      onChange({
        kind: "uploaded",
        avatarId: uploaded.avatarId,
        mimeType: uploaded.mimeType as UploadedMimeType,
        bgTone: activeTone,
      })
    } catch (cause) {
      setError(formatErrorMessage(cause))
    } finally {
      setUploading(false)
    }
  }

  return (
    <div
      className="rounded-[var(--r-md)] bg-canvas p-3 shadow-hairline"
      data-testid="avatar-picker"
    >
      <div className="flex items-center gap-3">
        <AgentAvatar
          avatar={value}
          name={name}
          providerId={providerId}
          ringBg="var(--bg-canvas)"
          size="lg"
        />
        <div className="flex flex-1 flex-wrap items-center gap-1.5">
          <Button
            aria-label={t.avatarShuffle}
            title={t.avatarShuffle}
            data-testid="avatar-shuffle"
            onClick={handleShuffle}
            size="icon-sm"
            variant="secondary"
          >
            <Shuffle size={14} />
          </Button>
          <Button
            aria-label={t.avatarUpload}
            title={t.avatarUpload}
            data-testid="avatar-upload-button"
            loading={uploading}
            onClick={() => inputRef.current?.click()}
            size="icon-sm"
            variant="secondary"
          >
            <Upload size={14} />
          </Button>
          <input
            accept="image/png,image/jpeg,image/webp,image/svg+xml"
            className="hidden"
            data-testid="avatar-upload-input"
            onChange={(event) => {
              void handleFileChange(event)
            }}
            ref={inputRef}
            type="file"
          />
        </div>
      </div>

      <div className="mt-2.5 flex items-center gap-1.5">
        {MORANDI_AVATAR_TONES.map((tone) => {
          const selected = activeTone === tone
          return (
            <button
              aria-label={tone}
              title={tone}
              aria-pressed={selected}
              className={`h-5 w-5 cursor-pointer rounded-full transition-transform hover:scale-105 ${
                selected
                  ? "ring-2 ring-accent ring-offset-2 ring-offset-canvas"
                  : "shadow-hairline"
              }`}
              data-testid={`avatar-tone-${tone}`}
              key={tone}
              onClick={() => handleToneSelect(tone)}
              style={{ backgroundColor: avatarToneVar(tone) }}
              type="button"
            />
          )
        })}
      </div>

      {error ? (
        <div
          className="mt-2 rounded-[var(--r-sm)] bg-status-fail px-2 py-1 text-[11px] text-status-fail-fg"
          data-testid="avatar-upload-error"
        >
          {error}
        </div>
      ) : null}
    </div>
  )
}
