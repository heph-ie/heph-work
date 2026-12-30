import { describe, expect, it } from "vitest"
import { resolveAgentIdentity } from "./agent-identity.js"

describe("resolveAgentIdentity", () => {
  it.each(["claude-code", "codex", "opencode", "pi", "antigravity"])(
    "uses the %s mark only for a known provider",
    (providerId) => {
      expect(
        resolveAgentIdentity({ id: "p", providerId, name: "Ada" }),
      ).toEqual({
        profileId: "p",
        providerId,
        label: "Ada",
        brandId: providerId,
        fallbackInitial: "A",
      })
    },
  )
  it.each([undefined, "custom", "codex-proxy", "constructor", "__proto__"])(
    "keeps %s neutral even when a name or ID resembles a brand",
    (providerId) => {
      const identity = resolveAgentIdentity({
        id: "claude-code",
        name: "codex",
        providerId,
      })
      expect(identity.brandId).toBeUndefined()
      expect(identity.providerId).toBe(providerId)
      expect(identity.label).toBe("codex")
      expect(identity.fallbackInitial).toBe("C")
    },
  )
  it("falls back to the author label, then profile ID, then a neutral mark", () => {
    expect(
      resolveAgentIdentity({ id: "p", name: " ", label: "🦊 Fox" })
        .fallbackInitial,
    ).toBe("🦊")
    expect(resolveAgentIdentity({ id: "p" }).label).toBe("p")
    expect(resolveAgentIdentity().fallbackInitial).toBe("?")
    expect(resolveAgentIdentity().brandId).toBeUndefined()
  })
})
