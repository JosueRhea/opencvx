import { StrictMode } from "react"
import { createRoot } from "react-dom/client"
import { SWRConfig } from "swr"
import "./index.css"
import { App } from "./App.tsx"
import { ThemeProvider } from "@/components/theme-provider.tsx"
import { Toaster } from "@/components/ui/sonner"

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ThemeProvider>
      <SWRConfig value={{ dedupingInterval: 1000 }}>
        <App />
        <Toaster />
      </SWRConfig>
    </ThemeProvider>
  </StrictMode>
)
