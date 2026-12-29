import { createClientPluginViteConfig } from "@heph/plugin-sdk/vite"
import tailwindcss from "@tailwindcss/vite"
import react from "@vitejs/plugin-react"
import { defineConfig } from "vite"

export default defineConfig(
  createClientPluginViteConfig([react(), tailwindcss()]),
)
