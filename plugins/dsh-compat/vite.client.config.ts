import { fileURLToPath } from "node:url"
import { defineConfig } from "vite"

export default defineConfig({
  build: {
    emptyOutDir: false,
    lib: {
      entry: fileURLToPath(new URL("./src/client-runtime.ts", import.meta.url)),
      formats: ["es"],
      fileName: () => "client-runtime.js",
    },
    rolldownOptions: { output: { codeSplitting: false } },
  },
})
