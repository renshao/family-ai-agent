/**
 * Vite configuration for the web app.
 *
 * In development the app runs on http://localhost:5173 and proxies `/api` to
 * the server on port 3000 (including the `/api/ws` WebSocket), so the browser
 * sees a single origin, as it does in production behind Caddy. Cookies,
 * passkeys and the WebSocket Origin check depend on that.
 *
 * The PWA plugin builds the web manifest and our own service worker
 * (`src/sw.ts`, "injectManifest" strategy) so the app can be installed to the
 * iPhone home screen and receive web push.
 */
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { VitePWA } from "vite-plugin-pwa";

/** Brand colour (indigo-600); matches the icons and `<meta name="theme-color">`. */
const THEME_COLOR = "#4f46e5";

export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    VitePWA({
      strategies: "injectManifest",
      srcDir: "src",
      filename: "sw.ts",
      // We register the worker ourselves (src/lib/pwa.ts).
      injectRegister: false,
      registerType: "autoUpdate",
      manifest: {
        name: "Family AI",
        short_name: "Family",
        description: "Family chat with a safe AI helper.",
        start_url: "/",
        scope: "/",
        display: "standalone",
        orientation: "portrait",
        background_color: "#ffffff",
        theme_color: THEME_COLOR,
        icons: [
          { src: "/icons/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
          { src: "/icons/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
          { src: "/icons/icon-maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
        ],
      },
      injectManifest: {
        // Precache the app shell only. API responses are never cached (see sw.ts).
        globPatterns: ["**/*.{js,css,html,svg,png,woff2}"],
      },
      devOptions: { enabled: false },
    }),
  ],
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      "/api": { target: "http://localhost:3000", ws: true },
    },
  },
});
