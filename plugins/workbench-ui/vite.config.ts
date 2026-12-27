import tailwindcss from "@tailwindcss/vite"
import react from "@vitejs/plugin-react"
import { defineConfig } from "vite"

export default defineConfig({
  plugins: [react(), tailwindcss()],
  build: {
    // Web bundle lives beside (not inside) the tsc package output in
    // `dist/`: `dist/index.js` + `dist/index.d.ts` stay the package
    // entry, `dist/web/` is what the daemon serves as static UI.
    outDir: "dist/web",
    emptyOutDir: true,
    // Allow for the full plugin icon registry and lazy syntax grammars.
    chunkSizeWarningLimit: 950,
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            { name: "avatars", test: /@dicebear/ },
            { name: "composer", test: /@tiptap|prosemirror/ },
            { name: "terminal", test: /@xterm/ },
            { name: "react", test: /node_modules\/react(-dom)?\// },
            { name: "icons", test: /lucide-react/ },
          ],
        },
      },
    },
  },
})
