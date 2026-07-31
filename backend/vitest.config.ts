import { defineConfig } from "vitest/config";

export default defineConfig({
  // Backend tests touch no CSS, but vite's postcss-config search walks UP the
  // directory tree and finds the web app's postcss.config.mjs at the repo root,
  // which loads tailwindcss from the ROOT node_modules. Locally that resolves
  // by accident; in CI the backend job installs only backend/ and the suite
  // died on "Cannot find module 'tailwindcss'". An explicit empty postcss
  // config stops the upward search at this package boundary.
  css: { postcss: { plugins: [] } },
  test: {
    include: ["src/**/*.test.ts"],
    environment: "node",
  },
});
