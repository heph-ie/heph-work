import react from "@vitejs/plugin-react"
import { defineConfig } from "vite"

export default defineConfig({
  plugins: [react()],
  build: {
    emptyOutDir: false,
    lib: {
      entry: "src/client.tsx",
      formats: ["es"],
      fileName: () => "client.js",
      cssFileName: "client",
    },
    rolldownOptions: {
      external: [
        "react",
        "react/jsx-runtime",
        "react-dom",
        "react-dom/client",
        "@heph/ui",
        "lucide-react",
        "@heph/plugin-sdk/client",
      ],
      output: { codeSplitting: false },
    },
  },
})
