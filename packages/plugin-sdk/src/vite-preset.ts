export function createClientPluginViteConfig<T>(plugins: T[]) {
  return {
    base: "./",
    plugins,
    build: {
      emptyOutDir: false,
      lib: {
        entry: "src/client.tsx",
        formats: ["es" as const],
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
        output: { chunkFileNames: "assets/[name]-[hash].js" },
      },
    },
  }
}
