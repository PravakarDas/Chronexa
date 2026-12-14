// HTTP security tests: run the production build against chronexa_test and
// exercise pages and auth endpoints over real HTTP. Run with `pnpm test:http`
// (which builds first). Kept separate from `pnpm test` because it needs a
// build and a free local port.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const root = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      "@": root,
      "server-only": path.resolve(root, "test/server-only-stub.ts"),
    },
  },
  test: {
    environment: "node",
    include: ["test/http/**/*.test.ts"],
    globalSetup: ["test/http/global-setup.ts"],
    setupFiles: ["test/setup.ts"],
    fileParallelism: false,
    testTimeout: 120_000,
    hookTimeout: 180_000,
  },
});
