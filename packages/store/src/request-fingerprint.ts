import { createHash } from "node:crypto"

function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex")
}

// Preserve array order and literal message text. Omit undefined properties as
// on the wire and sort object keys recursively (including config options).
function normalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalize)
  if (value === null || typeof value !== "object") return value
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, field]) => field !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, field]) => [key, normalize(field)]),
  )
}

// Only store hashes so an edit doesn't leave another copy of the original body.
export function fingerprint(request: object) {
  const normalized = normalize(request) as Record<string, unknown>
  return {
    request_fingerprint: digest(normalized),
    request_field_hashes: JSON.stringify(
      Object.fromEntries(
        Object.entries(normalized).map(([key, value]) => [key, digest(value)]),
      ),
    ),
  }
}

export function assertReplay(
  row: Record<string, unknown>,
  incoming: ReturnType<typeof fingerprint>,
) {
  if (row.request_fingerprint === incoming.request_fingerprint) return
  if (!row.request_field_hashes)
    throw new Error(
      "request_conflict: original request fingerprint unavailable",
    )
  const previous = JSON.parse(String(row.request_field_hashes))
  const next = JSON.parse(incoming.request_field_hashes)
  const fields = new Set([...Object.keys(previous), ...Object.keys(next)])
  const changed = Array.from(fields).filter(
    (key) => previous[key] !== next[key],
  )
  throw new Error(
    `request_conflict: changed fields: ${changed.sort().join(", ")}`,
  )
}
