import { createClientPluginViteConfig } from "@heph/plugin-sdk/vite"
import tailwindcss from "@tailwindcss/vite"
import react from "@vitejs/plugin-react"
import { defineConfig } from "vite"

const config = createClientPluginViteConfig([react(), tailwindcss()])
// The workbench import map exposes only defineClientPlugin. Bundle the URI codec.
const options = config.build.rolldownOptions
options.external = options.external.filter(
  (id) => id !== "@heph/plugin-sdk/client",
)

export default defineConfig(config)
