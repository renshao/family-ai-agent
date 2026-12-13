/**
 * Vitest configuration for the server. Tests create their own databases, so
 * they can run in parallel; the timeout allows for migrations.
 */
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    testTimeout: 20_000,
    hookTimeout: 60_000,
  },
});
