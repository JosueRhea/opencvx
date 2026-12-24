import { resolve } from "node:path"
import tailwindcss from "@tailwindcss/vite"
import react from "@vitejs/plugin-react"
import { defineConfig } from "vite"

// `npm run dev` shows the dashboard of this node, which has to run with `--control-url http://localhost:5173`.
const node = process.env.OPENCVX_NODE ?? "http://127.0.0.1:3210"

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: { alias: { "@": resolve(import.meta.dirname, "./src") } },
  // The content security policy allows no `data:` but for images.
  build: { assetsInlineLimit: 0, license: { fileName: "licenses.md" }, chunkSizeWarningLimit: 1500 },
  server: { proxy: { "^/(api|v1|app|oauth)/": node } },
})
