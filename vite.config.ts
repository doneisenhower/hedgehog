import { resolve } from "node:path";
import { defineConfig } from "vitest/config";

// Background (ES module, persistent MV2 page), popup and options pages.
// The content script is built separately as an IIFE (vite.content.config.ts)
// because content scripts cannot be ES modules.
export default defineConfig(({ mode }) => ({
  root: resolve(import.meta.dirname, "src"),
  resolve: {
    alias:
      mode === "e2e"
        ? [{ find: /^\.\/endpoints$/, replacement: resolve(import.meta.dirname, "src/pia/endpoints.e2e.ts") }]
        : [],
  },
  publicDir: resolve(import.meta.dirname, "public"),
  base: "./",
  build: {
    outDir: resolve(import.meta.dirname, mode === "e2e" ? "dist-e2e" : "dist"),
    emptyOutDir: true,
    target: "firefox140",
    minify: false, // readable output for AMO review and debugging
    sourcemap: false,
    modulePreload: { polyfill: false },
    rollupOptions: {
      input: {
        background: resolve(import.meta.dirname, "src/background/main.ts"),
        popup: resolve(import.meta.dirname, "src/ui/popup/index.html"),
        options: resolve(import.meta.dirname, "src/ui/options/index.html"),
        blocked: resolve(import.meta.dirname, "src/ui/blocked/index.html"),
      },
      output: {
        entryFileNames: "[name].js",
        chunkFileNames: "chunks/[name]-[hash].js",
        assetFileNames: "assets/[name]-[hash][extname]",
      },
    },
  },
  test: {
    root: import.meta.dirname,
    include: ["test/**/*.test.ts"],
    environment: "node",
  },
}));
