import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

const base = process.env.AGENTATOR_BASE?.trim() || "/";

export default defineConfig({
  plugins: [react()],
  base: base.endsWith("/") ? base : `${base}/`,
  server: {
    port: 5190,
    strictPort: true,
    proxy: {
      "/api": "http://127.0.0.1:8200",
    },
  },
  preview: {
    port: 4190,
    strictPort: true,
  },
});
