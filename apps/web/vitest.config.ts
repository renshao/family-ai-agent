/**
 * Vitest configuration for the web app's unit tests: pure client logic only
 * (no DOM, no Vite plugins), so the app's PWA and Tailwind plugins stay out.
 */
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
  },
});
