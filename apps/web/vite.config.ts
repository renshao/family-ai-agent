/**
 * Vite configuration for the web app.
 *
 * In development the app runs on http://localhost:5173 and proxies `/api` to
 * the server on port 3000, so the browser sees a single origin, as it does in
 * production behind Caddy. Cookies and passkeys depend on that.
 */
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      "/api": { target: "http://localhost:3000" },
    },
  },
});
