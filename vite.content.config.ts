import { resolve } from "node:path";
import { defineConfig } from "vite";

export default defineConfig(({ mode }) => ({
  publicDir: false,
  build: {
    outDir: resolve(import.meta.dirname, mode === "e2e" ? "dist-e2e" : "dist"),
    emptyOutDir: false,
    target: "firefox140",
    minify: false,
    lib: {
      entry: resolve(import.meta.dirname, "src/content/geo-block.ts"),
      formats: ["iife"],
      name: "piaGeoBlock",
      fileName: () => "geo-block.js",
    },
  },
}));
