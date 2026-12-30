import type { AgentProfile, NormalizedGateOption } from "./entities.js"

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
  0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
  0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
  0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
])

const SHA256_INIT = [
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c,
  0x1f83d9ab, 0x5be0cd19,
] as const

function rotr(x: number, n: number): number {
  return (x >>> n) | (x << (32 - n))
}

function encodeUtf8(str: string): number[] {
  const bytes: number[] = []
  for (let i = 0; i < str.length; i++) {
    const code = str.codePointAt(i)
    if (code === undefined) break
    if (code > 0xffff) i++
    if (code <= 0x7f) {
      bytes.push(code)
    } else if (code <= 0x7ff) {
      bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f))
    } else if (code <= 0xffff) {
      bytes.push(
        0xe0 | (code >> 12),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f),
      )
    } else {
      bytes.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3f),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f),
      )
    }
  }
  return bytes
}

/** Pure-JS SHA-256 hex digest with zero Node built-ins (browser-safe). */
function sha256Hex(input: string): string {
  const bytes = encodeUtf8(input)
  const bitLen = bytes.length * 8
  bytes.push(0x80)
  while ((bytes.length + 8) % 64 !== 0) {
    bytes.push(0)
  }
  const highBits = Math.floor(bitLen / 0x100000000)
  const lowBits = bitLen >>> 0
  for (let s = 24; s >= 0; s -= 8) bytes.push((highBits >>> s) & 0xff)
  for (let s = 24; s >= 0; s -= 8) bytes.push((lowBits >>> s) & 0xff)

  const hash = new Uint32Array(SHA256_INIT)
  const w = new Uint32Array(64)

  for (let offset = 0; offset < bytes.length; offset += 64) {
    for (let i = 0; i < 16; i++) {
      const j = offset + i * 4
      w[i] =
        ((bytes[j] << 24) |
          (bytes[j + 1] << 16) |
          (bytes[j + 2] << 8) |
          bytes[j + 3]) >>>
        0
    }
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3)
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10)
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0
    }

    let a = hash[0]
    let b = hash[1]
    let c = hash[2]
    let d = hash[3]
    let e = hash[4]
    let f = hash[5]
    let g = hash[6]
    let h = hash[7]

    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)
      const ch = (e & f) ^ (~e & g)
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)
      const maj = (a & b) ^ (a & c) ^ (b & c)
      const temp2 = (S0 + maj) >>> 0

      h = g
      g = f
      f = e
      e = (d + temp1) >>> 0
      d = c
      c = b
      b = a
      a = (temp1 + temp2) >>> 0
    }

    hash[0] = (hash[0] + a) >>> 0
    hash[1] = (hash[1] + b) >>> 0
    hash[2] = (hash[2] + c) >>> 0
    hash[3] = (hash[3] + d) >>> 0
    hash[4] = (hash[4] + e) >>> 0
    hash[5] = (hash[5] + f) >>> 0
    hash[6] = (hash[6] + g) >>> 0
    hash[7] = (hash[7] + h) >>> 0
  }

  let out = ""
  for (let i = 0; i < hash.length; i++) {
    out += hash[i].toString(16).padStart(8, "0")
  }
  return out
}

const PERSONA_FENCE_TAG = "agent_persona"
const PERSONA_TAG_PATTERN = new RegExp(
  `<(/?${PERSONA_FENCE_TAG}\\b[^>]*)>`,
  "gi",
)

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/[\r\n]+/g, " ")
}

/**
 * Computes a deterministic digest over the session-binding fields of an
 * `AgentProfile` so session resets and persona re-injection trigger if and
 * only if prompt, engine, policy or coordination instructions change.
 */
export function personaConfigHash(
  agent: Pick<
    AgentProfile,
    | "systemPrompt"
    | "providerId"
    | "permissionPolicy"
    | "hostToolsPolicy"
    | "botConfig"
  >,
): string {
  const coordinator = agent.botConfig?.codeWork === "workers"
  const worker = agent.botConfig?.worker
  const canonical = JSON.stringify([
    agent.systemPrompt ?? null,
    agent.providerId,
    agent.permissionPolicy,
    agent.hostToolsPolicy ?? null,
    agent.botConfig?.projectAccess ?? "all",
    [...(agent.botConfig?.allowedWorkspaceIds ?? [])].sort(),
    agent.botConfig?.memoryEnabled ?? false,
    ...(agent.botConfig?.defaultWorkspaceId ||
    agent.botConfig?.skillNames?.length
      ? [
          agent.botConfig.defaultWorkspaceId ?? null,
          [...(agent.botConfig.skillNames ?? [])].sort(),
        ]
      : []),
    ...(coordinator
      ? [
          "workers",
          worker?.providerId,
          worker?.model,
          worker?.permissionPolicy,
          Object.entries(worker?.configOptions ?? {}).sort(),
        ]
      : []),
  ])
  return sha256Hex(canonical)
}

/**
 * Wraps a non-empty `systemPrompt` in an `<agent_persona>` fence, escaping
 * attribute quotes in `name` and case-insensitively neutralizing literal
 * `<agent_persona>` / `</agent_persona>` tags inside the prompt body.
 */
export function formatAgentPersonaBlock(
  agent: Pick<AgentProfile, "name" | "permissionPolicy" | "systemPrompt">,
): string | undefined {
  const raw = agent.systemPrompt
  if (!raw) return undefined
  const trimmed = raw.trim()
  if (trimmed.length === 0) return undefined

  const escapedBody = trimmed.replace(
    PERSONA_TAG_PATTERN,
    (tag) => `<\\${tag.slice(1)}`,
  )
  return `<${PERSONA_FENCE_TAG} name="${escapeXmlAttr(agent.name)}" permissionPolicy="${escapeXmlAttr(agent.permissionPolicy)}">\n${escapedBody}\n</${PERSONA_FENCE_TAG}>`
}

/**
 * Normalizes legacy string gate options and structured `{ label, value?,
 * description? }` options into a uniform `{ label, value, description? }`
 * shape, returning `undefined` for malformed or blank entries.
 */
export function normalizeGateOption(
  raw: unknown,
): NormalizedGateOption | undefined {
  if (typeof raw === "string") {
    if (raw.trim().length === 0) return undefined
    return { label: raw, value: raw }
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return undefined
  }
  const record = raw as Record<string, unknown>
  if (typeof record.label !== "string" || record.label.trim().length === 0) {
    return undefined
  }
  const value =
    typeof record.value === "string" && record.value.trim().length > 0
      ? record.value
      : record.label
  const description =
    typeof record.description === "string" && record.description.length > 0
      ? record.description
      : undefined
  return description !== undefined
    ? { label: record.label, value, description }
    : { label: record.label, value }
}
