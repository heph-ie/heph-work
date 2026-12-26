import { defineConfig } from "vitest/config"

export default defineConfig({
  test: {
    environment: "node",
    include: ["**/*.test.ts", "**/*.test.tsx"],
    exclude: ["**/*.e2e.test.ts", "**/node_modules/**", "**/dist/**"],
  },
})
