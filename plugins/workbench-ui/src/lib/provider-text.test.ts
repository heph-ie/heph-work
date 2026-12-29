import { expect, it } from "vitest"
import { providerText } from "./provider-text.js"

it("hides inline URL credentials before masking query parameters", () => {
  expect(providerText("https://me:pass@site/?token=secret")).toBe(
    "https://••••••••@site/?token=••••••••",
  )
})

it("preserves visible output and whitespace while removing terminal control sequences", () => {
  expect(
    providerText(
      " \x1b[32mOK\x1b[0m\tfile\n\x1b]8;;https://host\x07link\x1b]8;;\x07\x00\u202E",
    ),
  ).toBe(" OK\tfile\nlink")
})

it("masks config, bearer credentials and shell option values including quoted spaces", () => {
  const output = providerText(
    "API_KEY=a123\nBearer demo\ncmd --password 'secret value' --token abc --api-key=\"two words\" --check",
  )
  expect(output).toContain("API_KEY=••••••••")
  expect(output).toContain("--check")
  expect(output).not.toMatch(/a123|demo|secret|value|abc|two|words/)
})
