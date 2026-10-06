import { defineConfig } from "vitest/config";
import path from "path";

export default defineConfig({
  test: {
    environment: "node",
    include: ["**/*.test.ts", "**/*.spec.ts"],
    // backend/ is its own package with its own vitest version, tsconfig, and no
    // "@" alias — its tests must run via `npm test` in backend/, not be swept
    // into the web run under the wrong toolchain (the web count was silently
    // inflated by them until this exclude).
    exclude: ["**/node_modules/**", "**/._*", "**/.*/**", "backend/**"],
    // Redirects the JSON-backed stores away from the live ./data directory for
    // every test file, not just the ones that remember to. See vitest.setup.ts.
    setupFiles: ["./vitest.setup.ts"],
  },
  // Next compiles JSX with React's automatic runtime, so components never
  // import React. esbuild's default is the classic React.createElement form,
  // which made any test that renders a component fail with "React is not
  // defined"; this matches the runtime Next uses.
  esbuild: { jsx: "automatic" },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./"),
    },
  },
});
